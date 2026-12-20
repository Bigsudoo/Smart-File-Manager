/** FR-18、DC-07：人工核对只追加日志和修正记录，不读入未授权的文件，不移动或删除文件。 */
import { lstat, realpath } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { dirname } from 'node:path'
import { withTransaction, type Database } from './db.ts'
import { DomainError } from './errors.ts'
import { executionTaskStatus } from './execution-plan.ts'
import type { FileOps } from './file-ops.ts'
import { isOurTempFile } from './file-ops.ts'
import type { Journal, JournalState } from './journal.ts'
import { assertWritableTarget, foldPath } from './paths.ts'
import type { ProtectedPolicy } from './policy.ts'
import type { RecoveryResult } from './recovery.ts'
import { TaskState } from './task-state.ts'

export interface RecoveryReviewItem {
  executionItemId: string
  taskId: string | null
  fromPath: string
  toPath: string
  tmpPath: string | null
  state: JournalState | 'interrupted'
  sequence: number | null
  reason: string
  canResolve: boolean
}

export interface RecoveryReviewInput {
  executionItemId: string
  expectedSequence: number
  resolution: 'committed' | 'rolledBack'
}

interface ReviewRow {
  execution_item_id: string
  task_id: string | null
  task_status: string | null
  from_path: string
  to_path: string
  owner_source: string | null
  owner_target: string | null
  tmp_path: string | null
  mode: 'rename' | 'copy'
  state: JournalState
  seq: number
  reason: string | null
  content_hash: string | null
  reverse_move: number
  result: 'success' | 'failed' | null
}

const REVIEW_ROWS = `SELECT j.execution_item_id, e.task_id, t.status AS task_status,
    j.from_path, j.to_path, e.from_path AS owner_source, e.to_path AS owner_target,
    COALESCE(j.tmp_path, p.tmp_path) AS tmp_path, j.mode, j.state, j.seq, j.reason, j.content_hash, e.result,
    (p.op = 'revertMove' OR EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id)) AS reverse_move
  FROM journal j
  JOIN journal p ON p.execution_item_id = j.execution_item_id AND p.seq = 1
  LEFT JOIN execution_items e ON e.id = j.execution_item_id
  LEFT JOIN tasks t ON t.id = e.task_id
  WHERE j.seq = (SELECT MAX(tip.seq) FROM journal tip WHERE tip.execution_item_id = j.execution_item_id)`

/** Reconcile only forward execution rows with ownership committed before the file operation. */
export function reconcileRecoveredExecutions(db: Database): void {
  const owned = db.prepare(`${REVIEW_ROWS}
    AND e.result = 'pending' AND p.op = 'move' AND t.status = 'executing'
    AND NOT EXISTS (SELECT 1 FROM revert_runs reverse WHERE reverse.id = e.execution_id)
    AND j.state IN ('committed', 'rolledBack', 'unknown')`).all() as unknown as ReviewRow[]
  if (!owned.length) return
  const taskState = new TaskState(db)
  const timestamp = new Date().toISOString()
  withTransaction(db, () => {
    const finish = db.prepare('UPDATE execution_items SET result = ?, error_code = ?, finished_at = ? WHERE id = ?')
    for (const item of owned) {
      const success = item.state === 'committed'
      const code = success ? null : item.state === 'unknown' ? 'E_MOVE_STATE_UNKNOWN' : 'E_TASK_STATE_INVALID'
      finish.run(success ? 'success' : 'failed', code, timestamp, item.execution_item_id)
    }
    for (const taskId of new Set(owned.map((item) => item.task_id!))) {
      if (db.prepare("SELECT 1 FROM execution_items WHERE task_id = ? AND result = 'pending' LIMIT 1").get(taskId)) continue
      const task = taskState.requireTask(taskId)
      const results = db.prepare(`SELECT e.result, COUNT(*) AS total FROM execution_items e
        WHERE e.task_id = ? AND e.result IN ('success', 'failed')
        AND NOT EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id) GROUP BY e.result`).all(taskId)
      const count = (state: string) => Number(results.find((row) => row.result === state)?.total ?? 0)
      const status = executionTaskStatus(db, taskId)
      taskState.completeExecution(taskId, status,
        { ...task.stats, executed: count('success'), failed: count('failed') }, status === 'ready' ? null : timestamp)
    }
  })
}

function listItem(row: ReviewRow, anomaly?: string): RecoveryReviewItem {
  const canResolve = row.state === 'unknown' && row.task_id !== null && row.reverse_move === 0 &&
    row.content_hash !== null && row.owner_source === row.from_path && row.owner_target === row.to_path &&
    (row.mode !== 'copy' || row.tmp_path !== null) &&
    (row.task_status === 'ready' || row.task_status === 'completed' || row.task_status === 'partially_failed')
  let reason = anomaly ?? row.reason ?? '待核对事务状态'
  if (row.task_id === null) reason += '。找不到所属任务，只能查看该记录。'
  else if (row.state === 'unknown' && !canResolve) reason += '。该记录缺少安全确认所需的信息。'
  return {
    executionItemId: row.execution_item_id, taskId: row.task_id, fromPath: row.from_path,
    toPath: row.to_path, tmpPath: row.tmp_path, state: row.state, sequence: row.seq, reason, canResolve,
  }
}

export function listRecoveryReviews(db: Database, report?: RecoveryResult): RecoveryReviewItem[] {
  const open = db.prepare(`${REVIEW_ROWS} AND j.state IN ('prepare', 'applied', 'unknown') ORDER BY j.created_at DESC`)
    .all() as unknown as ReviewRow[]
  const anomalies = new Map(report?.anomalies.map((item) => [item.executionItemId, item.reason]))
  // FR-12：同一执行项已在撤销结果解释的终态异常不再重复展示。未决事务仍需人工核对。
  if (anomalies.size) {
    const explained = db.prepare(`
      SELECT i.execution_item_id AS id, i.code, i.reason FROM revert_items i
      JOIN revert_runs r ON r.id = i.revert_run_id
      WHERE r.finished_at IS NOT NULL AND i.result IN ('notRecoverable', 'skipped')
        AND i.execution_item_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...anomalies.keys()]))
    for (const { id, code, reason } of explained) {
      const message = anomalies.get(String(id))
      if ((message === '记录为已完成，但目标文件不存在' && code === 'E_TASK_STATE_INVALID') ||
          (message === '记录为已完成，但目标哈希与日志不一致' && code === 'E_UNDO_CONFLICT' && String(reason).includes('被修改'))) {
        anomalies.delete(String(id))
      }
    }
  }
  const recent = db.prepare(`${REVIEW_ROWS} AND j.state IN ('committed', 'rolledBack')
    AND (j.actor IN ('recovery', 'user') OR j.execution_item_id IN (SELECT value FROM json_each(?)))
    ORDER BY j.created_at DESC LIMIT 100`).all(JSON.stringify([...anomalies.keys()])) as unknown as ReviewRow[]
  const interrupted = db.prepare("SELECT id FROM tasks WHERE status = 'executing' ORDER BY started_at DESC").all()
    .map((row): RecoveryReviewItem => ({
      taskId: String(row.id), executionItemId: String(row.id), state: 'interrupted', sequence: null,
      fromPath: '', toPath: '', tmpPath: null, canResolve: false,
      reason: '任务仍标记为执行中。应用无法确认中断时正在操作的文件，请查看执行记录和文件状态。',
    }))
  return [...open.map((row) => listItem(row)), ...interrupted,
    ...recent.map((row) => listItem(row, anomalies.get(row.execution_item_id)))]
}

export async function resolveRecoveryReview(
  db: Database, ops: FileOps, journal: Journal, policy: ProtectedPolicy, input: RecoveryReviewInput,
): Promise<RecoveryReviewItem> {
  if (!input || typeof input.executionItemId !== 'string' || input.executionItemId.trim() === '' ||
      !Number.isSafeInteger(input.expectedSequence) || input.expectedSequence < 1 ||
      (input.resolution !== 'committed' && input.resolution !== 'rolledBack')) {
    throw new DomainError('E_INVALID_ARGUMENT', '确认信息无效，请刷新恢复记录')
  }
  const statement = db.prepare(`${REVIEW_ROWS} AND j.execution_item_id = ?`)
  const row = statement.get(input.executionItemId) as unknown as ReviewRow | undefined
  if (!row || row.seq !== input.expectedSequence || !listItem(row).canResolve) {
    throw new DomainError('E_TASK_STATE_INVALID', '记录已变更或无法确认，请刷新后核对')
  }
  const taskState = new TaskState(db)
  const task = taskState.requireTask(row.task_id!)
  const roots = task.rangeRoots.map((scope) => scope.path)
  if (policy.failClosed) throw new DomainError('E_PATH_PROTECTED', '保护清单不完整，无法核对文件')
  for (const path of [row.from_path, row.to_path]) assertWritableTarget(path, roots, task.exclusions, policy)
  if (row.tmp_path !== null) {
    if (!isOurTempFile(row.tmp_path) || foldPath(dirname(row.tmp_path)) !== foldPath(dirname(row.to_path))) {
      throw new DomainError('E_PATH_OUT_OF_SCOPE', '临时路径与该事务不符')
    }
    assertWritableTarget(row.tmp_path, roots, task.exclusions, policy)
  }
  const committed = input.resolution === 'committed'
  const keepPath = committed ? row.to_path : row.from_path
  const emptyPath = committed ? row.from_path : row.to_path
  const checkEmptyPaths = async () => {
    const occupied = await inspectFile(emptyPath)
    const temp = row.tmp_path && await inspectFile(row.tmp_path)
    if (occupied || temp) throw new DomainError('E_UNDO_CONFLICT', '另一路径或临时位置仍有文件，无法安全确认')
  }
  await checkEmptyPaths()
  const before = await inspectFile(keepPath)
  const actualHash = before ? await ops.hashFile(keepPath).catch(() => null) : null
  if (!actualHash || actualHash !== row.content_hash) {
    throw new DomainError('E_UNDO_CONFLICT', '现有文件无法读取，或内容与事务记录不一致')
  }
  await checkEmptyPaths()
  const after = await inspectFile(keepPath)
  if (!after || !before || after.ino !== before.ino || after.dev !== before.dev ||
      after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
    throw new DomainError('E_UNDO_CONFLICT', '核对期间文件发生变化，请刷新后重试')
  }
  return withTransaction(db, () => {
    const current = statement.get(input.executionItemId) as unknown as ReviewRow | undefined
    const latest = journal.latest(input.executionItemId)
    if (!current || !latest || current.seq !== row.seq || !listItem(current).canResolve) {
      throw new DomainError('E_TASK_STATE_INVALID', '核对期间事务状态已变化，请刷新后重试')
    }
    const errorCode = committed ? null : 'E_TASK_STATE_INVALID'
    const reason = committed ? '人工核对：目标文件内容一致，源位置为空' : '人工核对：原文件内容一致，目标位置为空'
    const updated = journal.append({
      ...latest, state: input.resolution, tmpPath: row.tmp_path, errorCode, actor: 'user', reason,
    })
    db.prepare('UPDATE execution_items SET result = ?, error_code = ? WHERE id = ?')
      .run(committed ? 'success' : 'failed', errorCode, row.execution_item_id)
    const currentTask = taskState.requireTask(task.id)
    const diff = Number(committed) - Number(current.result === 'success')
    const stats = { ...currentTask.stats, executed: Math.max(0, currentTask.stats.executed + diff),
      failed: Math.max(0, currentTask.stats.failed - diff) }
    const status = executionTaskStatus(db, task.id)
    taskState.completeExecution(task.id, status, stats, status === 'ready' ? null : currentTask.finishedAt ?? updated.createdAt)
    return listItem({ ...current, state: updated.state, seq: updated.seq, reason })
  })
}

/** 区分路径缺失与权限拒绝，并验证最近存在的祖先没有被重定向。 */
async function inspectFile(path: string): Promise<Stats | null> {
  let candidate = path
  for (;;) {
    let info: Stats
    try {
      info = await lstat(candidate)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(candidate) === candidate) {
        throw new DomainError('E_PERMISSION_DENIED', '无法确认文件是否存在，请检查权限')
      }
      candidate = dirname(candidate)
      continue
    }
    const canonical = info.isSymbolicLink() ? null : await realpath(candidate).catch(() => null)
    if (!canonical || foldPath(canonical) !== foldPath(candidate)) {
      throw new DomainError('E_PATH_OUT_OF_SCOPE', '核对路径经过链接或无法确认其真实位置')
    }
    if (candidate === path && info.isFile()) return info
    if (candidate !== path && info.isDirectory()) return null
    throw new DomainError('E_UNDO_CONFLICT', '核对路径被目录或其他文件占用')
  }
}
