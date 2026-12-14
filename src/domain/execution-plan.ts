import type { Database } from './db.ts'
import { DomainError } from './errors.ts'

export interface ExecutionSelectionItem {
  proposalId: string
  targetPath: string
}

export interface ExecutionRow {
  proposal_id: string
  target_path: string
  from_path: string
  size: number
  mtime_ms: number
  content_hash: string | null
}

const COLUMNS = 'p.id AS proposal_id, p.target_path, f.abs_path AS from_path, f.size, f.mtime_ms, f.content_hash'
export const ATTEMPTED = `EXISTS (
  SELECT 1 FROM execution_items e WHERE e.task_id = p.task_id AND e.proposal_id = p.id
)`
export const UNATTEMPTED = `NOT ${ATTEMPTED}`
export const EXECUTION_READY = `p.status = 'confirmed' AND ${UNATTEMPTED}`

export function executionReadyCount(db: Database, taskId: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM proposals p WHERE p.task_id = ? AND ${EXECUTION_READY}`)
    .get(taskId)?.count ?? 0)
}

export function selectExecutionRows(
  db: Database, taskId: string, limit: number, selection?: ExecutionSelectionItem[],
): ExecutionRow[] {
  const query = `SELECT ${COLUMNS} FROM proposals p JOIN files f ON f.id = p.file_id
    WHERE p.task_id = ? AND ${EXECUTION_READY}`
  if (selection === undefined) {
    return db.prepare(`${query} ORDER BY f.abs_path LIMIT ?`).all(taskId, limit) as unknown as ExecutionRow[]
  }
  if (!Array.isArray(selection) || selection.length === 0 || selection.length > limit ||
    selection.some((item) => !item || typeof item.proposalId !== 'string' || typeof item.targetPath !== 'string') ||
    new Set(selection.map(({ proposalId }) => proposalId)).size !== selection.length) {
    throw new DomainError('E_INVALID_ARGUMENT', '执行清单为空、无效或超过单批上限')
  }
  // JSON 参数避免大批次触及 SQLite 的绑定参数数量上限。
  const rows = db.prepare(`${query} AND p.id IN (SELECT value FROM json_each(?)) ORDER BY f.abs_path`)
    .all(taskId, JSON.stringify(selection.map(({ proposalId }) => proposalId))) as unknown as ExecutionRow[]
  const expected = new Map(selection.map(({ proposalId, targetPath }) => [proposalId, targetPath]))
  if (rows.length !== selection.length || rows.some((row) => expected.get(row.proposal_id) !== row.target_path)) {
    throw new DomainError('E_TASK_STATE_INVALID', '执行清单已变化，请刷新预览并重新确认')
  }
  return rows
}

export function selectRetryRows(db: Database, taskId: string, executionId: string, limit: number): ExecutionRow[] {
  return db.prepare(
    `SELECT ${COLUMNS} FROM execution_items e
     JOIN proposals p ON p.id = e.proposal_id JOIN files f ON f.id = p.file_id
     WHERE e.task_id = ? AND e.execution_id = ? AND e.result = 'failed' AND p.status = 'confirmed'
       AND p.target_path = e.to_path
       AND COALESCE(e.error_code, '') NOT IN ('E_SOURCE_CHANGED', 'E_MOVE_STATE_UNKNOWN')
       AND NOT EXISTS (SELECT 1 FROM execution_items done WHERE done.task_id = e.task_id
                       AND done.proposal_id = e.proposal_id
                       AND (done.result = 'success' OR done.error_code IN ('E_SOURCE_CHANGED', 'E_MOVE_STATE_UNKNOWN')
                         OR (SELECT j.state FROM journal j WHERE j.execution_item_id = done.id ORDER BY j.seq DESC LIMIT 1) = 'unknown'))
       AND NOT EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id)
     ORDER BY f.abs_path LIMIT ?`,
  ).all(taskId, executionId, limit) as unknown as ExecutionRow[]
}

export function executionTaskStatus(db: Database, taskId: string): 'ready' | 'completed' | 'partially_failed' {
  const reviewable = db.prepare(`SELECT 1 AS found FROM proposals p
    WHERE p.task_id = ? AND p.status IN ('pending', 'confirmed', 'conflict') AND ${UNATTEMPTED} LIMIT 1`).get(taskId)
  if (reviewable) return 'ready'
  const unresolved = db.prepare(`SELECT 1 AS found FROM execution_items e
    WHERE e.task_id = ? AND e.result = 'failed'
      AND NOT EXISTS (SELECT 1 FROM execution_items done WHERE done.task_id = e.task_id
                      AND done.proposal_id = e.proposal_id AND done.result = 'success')
      AND NOT EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id) LIMIT 1`).get(taskId)
  return unresolved ? 'partially_failed' : 'completed'
}

export function hasUnrevertedMoves(db: Database, taskId: string): boolean {
  return db.prepare(`SELECT 1 AS found FROM execution_items e WHERE e.task_id = ? AND e.result = 'success'
    AND NOT EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id)
    AND NOT EXISTS (SELECT 1 FROM revert_items i WHERE i.execution_item_id = e.id AND i.result = 'reverted')
    LIMIT 1`).get(taskId) !== undefined
}
