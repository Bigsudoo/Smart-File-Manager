/**
 * 文件操作原语。
 *
 * 依据 ADR-002 §3/§4 与 ADR-003 §5。
 *
 * 当前为 **degraded 实现**：Node 没有 `MoveFileExW(MOVEFILE_WRITE_THROUGH)` 与
 * `SetFileInformationByHandle`，因此无法提供写穿与句柄绑定保证。
 * 该实现只用于把执行器的时序与日志跑通；native 插件接入后，
 * 用同一个 `FileOps` 接口替换实现，执行器与测试不需要改动。
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises'
import { scanTiming } from './scan-timing.ts'
import { dirname, join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { DomainError } from './errors.ts'
import { foldPath, isWithin } from './paths.ts'

export interface FileStat {
  size: number
  mtimeMs: number
}

export interface FileOps {
  /** 该路径是否存在且为普通文件；目录或不存在都返回 null。 */
  statFile(path: string): Promise<FileStat | null>
  /** 计算内容哈希，返回 `<算法>:<hex>`，算法标识随值一起存储。 */
  hashFile(path: string): Promise<string>
  /** 改名；目标必须不存在，否则抛 E_NAME_CONFLICT（BR-02）。 */
  renameNoOverwrite(from: string, to: string): Promise<void>
  /** 复制文件（不删除源）。 */
  copyFile(from: string, to: string): Promise<void>
  /** 删除文件；仅用于跨卷移动的内部步骤与临时文件清理。 */
  unlink(path: string): Promise<void>
  /** 确保目录存在（幂等）；用于把文件移入尚不存在的目标目录。 */
  ensureDir(dir: string): Promise<void>
  /**
   * 从 dir 开始向上清理空目录，直到授权根边界（不删除授权根）。
   * 仅当目录树内没有任何文件或符号链接时删除；只含空子目录也视为空，并一并清理。
   */
  pruneEmptyDirs(dir: string, stopRoots: readonly string[]): Promise<void>
  /** 刷新文件内容到磁盘；degraded 实现为空操作。 */
  flushFile(path: string): Promise<void>
  /** 刷新目录项；degraded 实现为空操作。 */
  flushDirectory(path: string): Promise<void>
  /** 生成临时文件名，格式必须满足 ADR-002 §1（`.<原名>.fm-tmp-<hex16>`）。 */
  tempNameFor(targetPath: string): string
}

const HASH_ALGO = 'sha256'

/**
 * 哈希 worker 客户端（NFR-P-10）：
 * - 惰性启动，失败或退出后自动禁用并回退主线程计算，不阻塞业务；
 * - 可用 `FOLIOMIND_HASH_WORKER=0` 关闭，便于排查与对比基准。
 */
class HashWorkerClient {
  private worker: Worker | null = null
  private disabled = false
  private seq = 0
  private readonly waiters = new Map<number, { resolve: (hash: string) => void; reject: (error: Error) => void }>()

  private ensure(): Worker | null {
    if (this.disabled) return null
    if (process.env.FOLIOMIND_HASH_WORKER === '0') {
      this.disabled = true
      return null
    }
    if (this.worker) return this.worker
    try {
      const url = new URL('../worker/hash-worker.mjs', import.meta.url)
      if (!existsSync(url)) {
        this.disabled = true
        return null
      }
      const worker = new Worker(url)
      worker.unref()
      worker.on('message', (message: { id?: number; hash?: string; error?: string }) => {
        const waiter = message.id === undefined ? undefined : this.waiters.get(message.id)
        if (!waiter) return
        this.waiters.delete(message.id!)
        if (typeof message.hash === 'string') waiter.resolve(message.hash)
        else waiter.reject(new Error(message.error ?? '哈希 worker 返回异常'))
        if (this.waiters.size === 0) this.worker?.unref()
      })
      const failAll = (reason: string) => {
        this.disabled = true
        for (const waiter of this.waiters.values()) waiter.reject(new Error(reason))
        this.waiters.clear()
        this.worker?.unref()
      }
      worker.on('error', (error) => failAll(`哈希 worker 异常：${error.message}`))
      worker.on('exit', () => failAll('哈希 worker 已退出'))
      this.worker = worker
      return worker
    } catch {
      this.disabled = true
      return null
    }
  }

  async hash(path: string): Promise<string> {
    const worker = this.ensure()
    if (!worker) throw new Error('哈希 worker 不可用')
    worker.ref()
    const id = ++this.seq
    return new Promise<string>((resolve, reject) => {
      this.waiters.set(id, { resolve, reject })
      worker.postMessage({ id, path })
    })
  }
}

const hashWorker = new HashWorkerClient()

function hashFileInline(path: string): Promise<string> {
  const hash = createHash(HASH_ALGO)
  return new Promise<string>((resolve, reject) => {
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(`${HASH_ALGO}:${hash.digest('hex')}`))
    stream.on('error', reject)
  })
}

/** 默认实现：Node 原生 API，无写穿保证（durability=best_effort）。 */
export class NodeFileOps implements FileOps {
  async statFile(path: string): Promise<FileStat | null> {
    try {
      const info = await stat(path)
      if (!info.isFile()) return null
      return { size: Number(info.size), mtimeMs: Number(info.mtimeMs) }
    } catch {
      return null
    }
  }

  async hashFile(path: string): Promise<string> {
    scanTiming()?.hashed()
    try {
      return await hashWorker.hash(path)
    } catch {
      // worker 不可用或失败：回退主线程，保证执行器仍能工作（degraded）。
      return hashFileInline(path)
    }
  }

  async renameNoOverwrite(from: string, to: string): Promise<void> {
    if ((await this.statFile(to)) !== null) {
      throw new DomainError('E_NAME_CONFLICT', '目标已存在同名文件', { from, to })
    }
    try {
      await rename(from, to)
    } catch (error) {
      throw mapFsError(error, from, to)
    }
  }

  async copyFile(from: string, to: string): Promise<void> {
    try {
      await mkdir(dirname(to), { recursive: true })
      await copyFile(from, to)
    } catch (error) {
      throw mapFsError(error, from, to)
    }
  }

  async unlink(path: string): Promise<void> {
    try {
      await unlink(path)
    } catch (error) {
      throw mapFsError(error, path, path)
    }
  }

  async ensureDir(dir: string): Promise<void> {
    // 目录已存在时直接返回：某些安全软件会对「对已存在目录调用 mkdir」报 EPERM。
    if (existsSync(dir)) return
    try {
      await mkdir(dir, { recursive: true })
    } catch (error) {
      throw mapFsError(error, dir, dir)
    }
  }

  async pruneEmptyDirs(startDir: string, stopRoots: readonly string[]): Promise<void> {
    if (stopRoots.length === 0) return
    let dir = resolve(startDir)
    const boundary = [...stopRoots]
      .sort((a, b) => foldPath(b).length - foldPath(a).length)
      .find((root) => isWithin(dir, root))
    if (!boundary) return
    let realBoundary: string
    try {
      realBoundary = await realpath(boundary)
    } catch {
      return
    }
    while (isWithin(dir, boundary) && foldPath(dir) !== foldPath(boundary)) {
      let info
      try {
        info = await lstat(dir)
      } catch {
        return
      }
      if (!info.isDirectory() || info.isSymbolicLink()) return
      let realDir: string
      try {
        realDir = await realpath(dir)
      } catch {
        return
      }
      if (!isWithin(realDir, realBoundary) || foldPath(realDir) === foldPath(realBoundary)) return
      const dirs: string[] = []
      if (!(await collectEmptyDirs(dir, realBoundary, dirs))) return
      try {
        for (const candidate of dirs) {
          await rmdir(candidate)
          await this.flushDirectory(dirname(candidate))
        }
      } catch {
        return
      }
      dir = dirname(dir)
    }
  }

  async flushFile(path: string): Promise<void> {
    try {
      const handle = await open(path, 'r+')
      try {
        await handle.sync()
      } finally {
        await handle.close()
      }
    } catch {
      // 刷新失败不改变业务结论；durability 已在健康状态里标注为 best_effort。
    }
  }

  async flushDirectory(_path: string): Promise<void> {
    // Windows 上目录句柄刷新需要 native 插件（ADR-002 §9），degraded 模式下无法执行。
  }

  tempNameFor(targetPath: string): string {
    const separator = targetPath.includes('\\') ? '\\' : '/'
    const index = targetPath.lastIndexOf(separator)
    const dir = index >= 0 ? targetPath.slice(0, index) : '.'
    const name = index >= 0 ? targetPath.slice(index + 1) : targetPath
    return `${dir}${separator}.${name}.fm-tmp-${randomBytes(8).toString('hex')}`
  }
}

export function mapFileAccessError(error: unknown, from: string, to: string): DomainError | null {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' ? mapFsError(error, from, to) : null
}

export function mapFsError(error: unknown, from: string, to: string): DomainError {
  const code = (error as NodeJS.ErrnoException).code
  switch (code) {
    case 'EEXIST':
      return new DomainError('E_NAME_CONFLICT', `目标已存在同名文件：${to}`, { from, to, cause: code })
    case 'EPERM':
      // Windows 上 EPERM 很少真的是"同名"，更常见于杀软/策略/沙箱拦截写入。
      return new DomainError(
        'E_PERMISSION_DENIED',
        `系统拒绝写入：${to}（${code}，可能被杀毒软件、系统策略或受限运行环境拦截）`,
        { from, to, cause: code },
      )
    case 'EBUSY':
    case 'EACCES':
      return new DomainError('E_PERMISSION_DENIED', `文件被占用或无访问权限：${from} → ${to}（${code}）`, {
        from,
        to,
        cause: code,
      })
    case 'ENOSPC':
      return new DomainError('E_INTERNAL', `磁盘空间不足：${to}`, { from, to, cause: code })
    case 'ENOENT':
      return new DomainError('E_TASK_STATE_INVALID', `文件或目录不存在：${from} → ${to}`, { from, to, cause: code })
    default:
      return new DomainError('E_INTERNAL', `文件操作失败：${from} → ${to}（${code ?? String(error)}）`, {
        from,
        to,
        cause: code ?? String(error),
      })
  }
}

/** 递归检查目录树：仅当不含任何文件、符号链接或重解析点时返回 true，并按子目录优先收集待删空目录。 */
async function collectEmptyDirs(dir: string, realBoundary: string, dirs: string[]): Promise<boolean> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  for (const entry of entries) {
    const child = join(dir, entry.name)
    let info
    try {
      info = await lstat(child)
    } catch {
      return false
    }
    if (info.isSymbolicLink() || !info.isDirectory()) return false
    let realChild: string
    try {
      realChild = await realpath(child)
    } catch {
      return false
    }
    if (!isWithin(realChild, realBoundary)) return false
    if (!(await collectEmptyDirs(child, realBoundary, dirs))) return false
  }
  dirs.push(dir)
  return true
}

/** 临时文件命名是否合法（恢复期只允许处理这种文件，ADR-002 RC-S1）。 */
export const TEMP_FILE_PATTERN = /^\.[^\\/]+\.fm-tmp-[0-9a-f]{16}$/

/** 校验某个路径是否是本应用创建的临时文件。 */
export function isOurTempFile(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? ''
  return TEMP_FILE_PATTERN.test(name)
}
