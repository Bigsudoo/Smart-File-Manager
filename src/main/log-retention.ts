/**
 * 日志保留：启动时清理应用自己的旧日志文件（settings.logRetentionDays）。
 * 只处理 `*.log`，只删除超过保留期的文件，绝不触碰用户文件。
 */

import { readdir, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export interface PruneResult {
  removed: string[]
}

export async function pruneOldLogs(
  dir: string,
  retentionDays: number,
  options: { keepPath?: string | null; now?: number } = {},
): Promise<PruneResult> {
  const cutoff = (options.now ?? Date.now()) - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return { removed: [] }
  }
  const removed: string[] = []
  for (const name of entries) {
    if (!name.endsWith('.log')) continue
    const full = join(dir, name)
    if (options.keepPath && full === options.keepPath) continue
    const info = await stat(full).catch(() => null)
    if (info === null || !info.isFile() || info.mtimeMs >= cutoff) continue
    const deleted = await unlink(full).then(
      () => true,
      () => false,
    )
    if (deleted) removed.push(full)
  }
  return { removed }
}
