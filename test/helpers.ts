/** 测试辅助：临时目录、文件快照、假保护策略。 */

import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProtectedPolicy } from '../src/domain/policy.ts'
import { buildProtectedPolicy } from '../src/domain/policy.ts'
import type { TaskService } from '../src/domain/service.ts'
import type { ScanJob } from '../src/domain/types.ts'

/** 启动扫描作业并轮询到终态（FR-19：扫描是异步作业）。 */
export async function scanAndWait(service: TaskService, taskId: string, timeoutMs = 30_000): Promise<ScanJob> {
  service.startScan(taskId)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = service.getScanJob(taskId)
    if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`扫描作业未在 ${timeoutMs}ms 内结束：${taskId}`)
}

export async function makeTempDir(prefix = 'foliomind-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

export async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true })
}

export async function touch(dir: string, relPath: string, content = 'x'): Promise<string> {
  const target = join(dir, relPath)
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, content, 'utf8')
  return target
}

/**
 * 构造与真实环境隔离的保护策略：
 * 用假路径作为系统目录，避免测试临时目录落在真实的 %USERPROFILE%\AppData 下被判为受保护。
 */
export function fakePolicy(overrides: Partial<ProtectedPolicy> = {}): ProtectedPolicy {
  const policy = buildProtectedPolicy({
    env: {
      SystemRoot: 'C:\\Windows-Fake',
      ProgramFiles: 'C:\\ProgramFiles-Fake',
      ProgramData: 'C:\\ProgramData-Fake',
      USERPROFILE: 'C:\\Users\\fake-user',
    },
    includeDriveRoots: false,
  })
  return { ...policy, ...overrides }
}

/** 递归快照：路径 → 大小 + mtime，用于断言"未改动文件系统"（BR-01）。 */export async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        result[abs] = 'dir'
        await walk(abs)
        continue
      }
      const info = await stat(abs)
      result[abs] = `file:${info.size}:${info.mtimeMs}`
    }
  }
  await walk(root)
  return result
}

/**
 * 为执行器测试准备最小可用数据：任务、文件记录、已确认建议。
 *
 * execution_items 对 tasks / proposals 有外键（DC-02），所以执行测试不能只写文件系统，
 * 必须先落这三行，否则会触发 FOREIGN KEY constraint failed。
 */
export function seedConfirmedProposal(
  db: import('../src/domain/db.ts').Database,
  input: { taskId?: string; fileId?: string; proposalId?: string; fromPath: string; toPath: string },
): { taskId: string; fileId: string; proposalId: string } {
  const taskId = input.taskId ?? `task-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  const fileId = input.fileId ?? `file-${Math.random().toString(16).slice(2, 10)}`
  const proposalId = input.proposalId ?? `proposal-${Math.random().toString(16).slice(2, 10)}`
  const now = new Date().toISOString()

  db.prepare(
    `INSERT INTO tasks (id, status, range_roots, include_types, exclusions, protected_dir_policy, stats, created_at, started_at, finished_at)
     VALUES (?, 'ready', ?, '["document"]', ?, 'skip', ?, ?, ?, ?)`,
  ).run(
    taskId,
    JSON.stringify([{ path: input.fromPath, fileCount: 1, readable: true }]),
    JSON.stringify({ dirs: [], keywords: [], extensions: [] }),
    JSON.stringify({ filesScanned: 1, proposalsTotal: 1, proposalsConfirmed: 1, executed: 0, failed: 0 }),
    now,
    now,
    null,
  )

  db.prepare(
    `INSERT INTO files (id, task_id, abs_path, rel_path, size, mtime_ms, content_hash, file_type, parse_status)
     VALUES (?, ?, ?, ?, 1, ?, NULL, 'document', 'parsed')`,
  ).run(fileId, taskId, input.fromPath, input.fromPath.split(/[\\/]/).pop() ?? input.fromPath, Date.now())

  db.prepare(
    `INSERT INTO proposals (id, task_id, file_id, action, target_path, keywords, snippet, confidence_tier, status, reason, topic, conflict_id)
     VALUES (?, ?, ?, 'move', ?, '[]', '', 'high', 'confirmed', '测试数据', NULL, NULL)`,
  ).run(proposalId, taskId, fileId, input.toPath)

  return { taskId, fileId, proposalId }
}
