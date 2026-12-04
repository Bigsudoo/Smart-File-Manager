/** 批内目标占用判定（FR-08、DC-06）。 */

import type { Database } from './db.ts'
import { isDomainError } from './errors.ts'

export function foldPath(path: string): string {
  return path.replace(/\//g, '\\').toLowerCase()
}

export function hasTargetReservation(db: Database, taskId: string, proposalId: string, targetPath: string): boolean {
  const target = foldPath(targetPath)
  const reservations = db.prepare(
    "SELECT target_path FROM proposals WHERE task_id = ? AND id <> ? AND status IN ('pending', 'confirmed')",
  ).iterate(taskId, proposalId) as Iterable<{ target_path: string }>
  for (const row of reservations) {
    if (foldPath(row.target_path) === target) return true
  }
  return false
}

/** 全局策略只处理可编辑任务的未决记录，完成、撤销或执行中的任务不进入批量处理。 */
export async function renameExistingConflicts(
  db: Database,
  detect: (taskId: string) => Promise<unknown>,
): Promise<{ tasks: number; renamed: number; remaining: number }> {
  const tasks = db.prepare(
    "SELECT DISTINCT t.id FROM tasks t JOIN conflicts c ON c.task_id = t.id WHERE t.status = 'ready' AND c.resolved = 0 ORDER BY t.id",
  ).all() as Array<{ id: string }>
  const countRenamed = db.prepare("SELECT COUNT(*) AS count FROM conflicts WHERE task_id = ? AND resolved = 1 AND strategy = 'keepBoth'")
  const countPending = db.prepare('SELECT COUNT(*) AS count FROM conflicts WHERE task_id = ? AND resolved = 0')
  let renamed = 0
  let remaining = 0
  for (const { id } of tasks) {
    const before = countRenamed.get(id) as { count: number }
    try {
      await detect(id)
    } catch (error) {
      if (!isDomainError(error) || (error.code !== 'E_TASK_BUSY' && error.code !== 'E_TASK_NOT_FOUND')) throw error
    }
    const after = countRenamed.get(id) as { count: number }
    const pending = countPending.get(id) as { count: number }
    renamed += Math.max(0, after.count - before.count)
    remaining += pending.count
  }
  return { tasks: tasks.length, renamed, remaining }
}
