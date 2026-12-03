/** 批内目标占用判定（FR-08、DC-06）。 */

import type { Database } from './db.ts'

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
