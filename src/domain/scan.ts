/**
 * 扫描器：枚举文件系统元数据并落库。
 *
 * 依据 docs/srs.md：
 * - FR-05：扫描并建立文件快照（路径、大小、修改时间、内容哈希）；
 * - BR-01：扫描阶段只读，不产生任何写入到文件系统的操作；
 * - BR-05 / BR-06：受保护目录与排除项在入口处生效；
 * - DC-07 的前置：不跟随符号链接，避免扫描越界（ADR-003 PT-13）。
 *
 * 性能目标 NFR-P-01：元数据吞吐 ≥500 文件/秒（分批提交，每批 500 行）。
 */

import { open, readdir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { FileOps } from './file-ops.ts'
import { DomainError } from './errors.ts'
import { foldPath, matchesExclusion } from './paths.ts'
import { classifyFileType, detectProjectRoot, isHardProtected, type ProtectedPolicy } from './policy.ts'
import type { Exclusions, FileType, ScannedFile } from './types.ts'

export interface WalkOptions {
  includeTypes: readonly FileType[]
  exclusions: Exclusions
  policy: ProtectedPolicy
  /** 是否把项目根整体跳过（BR-25 默认 skip）。 */
  skipProjectRoots?: boolean
  /** 已分类目录仅跳过扫描，仍可作为整理目标。 */
  skipDirs?: readonly string[]
  /** 单次扫描的文件上限，防止误选大目录时失控。 */
  maxFiles?: number
  /** 协作式检查点：每处理若干项调用一次，用于暂停 / 取消（FR-19）。 */
  checkpoint?: () => Promise<void>
  /** 进度回调：已匹配文件数与当前目录（NFR-P-10 进度 ≥1Hz）。 */
  onProgress?: (filesMatched: number, currentDir: string) => void
}

export interface WalkStats {
  visitedDirs: number
  filesMatched: number
  filesSkippedByType: number
  filesSkippedByExclusion: number
  dirsSkippedProtected: number
  dirsSkippedProject: number
  dirsSkippedCategory: number
  symlinksSkipped: number
  unreadableDirs: number
  truncated: boolean
}

export interface WalkResult {
  files: ScannedFile[]
  stats: WalkStats
}

function emptyStats(): WalkStats {
  return {
    visitedDirs: 0,
    filesMatched: 0,
    filesSkippedByType: 0,
    filesSkippedByExclusion: 0,
    dirsSkippedProtected: 0,
    dirsSkippedProject: 0,
    dirsSkippedCategory: 0,
    symlinksSkipped: 0,
    unreadableDirs: 0,
    truncated: false,
  }
}

/** 扫描被取消时抛出；由服务层捕获后丢弃已生成的数据（FR-19、BR-01）。 */
export class ScanAbortError extends Error {
  constructor() {
    super('扫描已取消')
    this.name = 'ScanAbortError'
  }
}

/**
 * 扫描协作控制：暂停 / 继续 / 取消（FR-19）。
 *
 * 扫描器在每个目录与每 N 个文件处调用 `checkpoint()`：
 * - 暂停时挂起，直到 `resume()` 或 `cancel()`；
 * - 取消时抛 `ScanAbortError`，由调用方负责中止并清理部分结果。
 * 「取消 ≤2s 停止新操作」由检查点粒度保证（每目录 / 每 200 个文件）。
 */
export class ScanControl {
  private state: 'running' | 'paused' | 'cancelling' = 'running'
  private waiters: Array<() => void> = []

  get status(): 'running' | 'paused' | 'cancelling' {
    return this.state
  }

  pause(): void {
    if (this.state === 'running') this.state = 'paused'
  }

  resume(): void {
    if (this.state !== 'paused') return
    this.state = 'running'
    this.wake()
  }

  cancel(): void {
    this.state = 'cancelling'
    this.wake()
  }

  async checkpoint(): Promise<void> {
    if (this.state === 'cancelling') throw new ScanAbortError()
    if (this.state === 'paused') {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    if (this.isCancelling()) throw new ScanAbortError()
  }

  private isCancelling(): boolean {
    return this.state === 'cancelling'
  }

  private wake(): void {
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter()
  }
}

/** 读取目录项；不可读目录返回空数组并计数，而不是抛错中断整批（NFR-R-06）。 */
async function readEntries(dir: string): Promise<Dirent[] | null> {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return null
  }
}

/**
 * 递归枚举单个授权根下的文件。
 *
 * 显式跳过：符号链接、受保护目录、排除项、已分类目录和项目根（默认）。
 */
export async function walkRoot(root: string, options: WalkOptions): Promise<WalkResult> {
  const policy = options.policy
  if (policy.failClosed) {
    throw new DomainError('E_PATH_PROTECTED', '保护清单不完整（环境变量缺失），拒绝扫描', {
      missingEnv: policy.missingEnv,
    })
  }

  const base = resolve(root)
  const files: ScannedFile[] = []
  const stats = emptyStats()
  const maxFiles = options.maxFiles ?? 5000
  const skipProjects = options.skipProjectRoots !== false
  const categoryRoots = new Set(options.skipDirs?.map(foldPath))

  const stack: string[] = [base]
  while (stack.length > 0) {
    await options.checkpoint?.()
    const dir = stack.pop()!
    if (isHardProtected(dir, policy)) {
      stats.dirsSkippedProtected += 1
      continue
    }
    if (matchesExclusion(dir, options.exclusions)) {
      continue
    }
    if (dir !== base && categoryRoots.size > 0 && categoryRoots.has(foldPath(dir))) {
      stats.dirsSkippedCategory += 1
      continue
    }
    if (skipProjects && dir !== base) {
      const detection = detectProjectRoot(dir, { stopAt: base })
      if (detection.isProjectRoot) {
        stats.dirsSkippedProject += 1
        continue
      }
    }

    const entries = await readEntries(dir)
    if (entries === null) {
      stats.unreadableDirs += 1
      continue
    }
    stats.visitedDirs += 1

    for (const entry of entries) {
      const absPath = join(dir, entry.name)

      if (entry.isSymbolicLink()) {
        stats.symlinksSkipped += 1
        continue
      }
      if (entry.isDirectory()) {
        stack.push(absPath)
        continue
      }
      if (!entry.isFile()) continue

      const officeLock = /^~\$.*\.(?:doc[xm]?|dot[xm]?|xls[xmb]?|xlt[xm]?|ppt[xm]?|pps[xm]?|pot[xm]?)$/i.test(entry.name)
      if (officeLock || matchesExclusion(absPath, options.exclusions)) {
        stats.filesSkippedByExclusion += 1
        continue
      }

      const fileType = classifyFileType(entry.name)
      if (!options.includeTypes.includes(fileType)) {
        stats.filesSkippedByType += 1
        continue
      }

      const meta = await statSafe(absPath)
      if (meta === null) continue

      files.push({
        absPath,
        relPath: relative(base, absPath),
        size: meta.size,
        mtimeMs: meta.mtimeMs,
        fileType,
      })
      stats.filesMatched += 1
      options.onProgress?.(stats.filesMatched, dir)
      // 每 200 个文件一个检查点：保证取消在 ≤2s 内停止新的读取（FR-19）。
      if (stats.filesMatched % 200 === 0) await options.checkpoint?.()

      if (files.length >= maxFiles) {
        stats.truncated = true
        return { files, stats }
      }
    }
  }

  return { files, stats }
}

/** FR-05：保留枚举顺序，限制同时打开的文件数。读取失败或读期间变化的文件不生成建议。 */
export async function snapshotFiles(
  files: ScannedFile[], ops: FileOps, authorize: (path: string) => Promise<string | null>,
  checkpoint: () => Promise<void>,
): Promise<ScannedFile[]> {
  const stable: ScannedFile[] = []
  for (let i = 0; i < files.length; i += 4) {
    await checkpoint()
    const batch = files.slice(i, i + 4)
    const results = await Promise.all(batch.map(async (file) => {
      const path = await authorize(file.absPath)
      if (!path) return null
      const contentHash = await ops.hashFile(path).catch(() => null)
      if (!contentHash) return null
      const current = await ops.statFile(path)
      if (!current || current.size !== file.size || current.mtimeMs !== file.mtimeMs) return null
      return { ...file, contentHash }
    }))
    for (const result of results) if (result) stable.push(result)
  }
  return stable
}

async function statSafe(path: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const handle = await open(path, 'r')
    try {
      const st = await handle.stat()
      return { size: Number(st.size), mtimeMs: Number(st.mtimeMs) }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}
