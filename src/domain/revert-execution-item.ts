import type { Database } from './db.ts'
import { isDomainError } from './errors.ts'
import type { MoveTransaction } from './executor.ts'
import { mapFileAccessError, type FileOps, type FileStat } from './file-ops.ts'
import type { RevertItemDto, RevertOptions } from './service.ts'

export interface RevertExecutionRow {
  id: string
  proposal_id: string
  from_path: string
  to_path: string
}

const OCCUPIED_RETRY_HINT = '文件可能正被其他程序占用，关闭后重试'

function describeFailure(reason: string | null, code: string | null): string | null {
  if (code === 'E_PERMISSION_DENIED' || code === 'E_FILE_OCCUPIED') {
    return reason ? `${reason}。${OCCUPIED_RETRY_HINT}` : OCCUPIED_RETRY_HINT
  }
  return reason
}

export async function revertExecutionItem(
  db: Database,
  ops: FileOps,
  transaction: MoveTransaction,
  row: RevertExecutionRow,
  taskId: string,
  revertId: string,
  mode: NonNullable<RevertOptions['mode']>,
): Promise<RevertItemDto> {
  try {
    const check = await precheckRevert(db, ops, row)
    if ('code' in check) {
      return { executionItemId: row.id, result: mode === 'recoverableOnly' ? 'skipped' : 'notRecoverable', ...check }
    }
    const outcome = await transaction.run({
      taskId,
      proposalId: row.proposal_id,
      fromPath: row.to_path,
      toPath: row.from_path,
      executionId: revertId,
      op: 'revertMove',
      expectedSource: check,
    })
    if (outcome.errorCode === 'E_SOURCE_CHANGED') {
      return {
        executionItemId: row.id, result: mode === 'recoverableOnly' ? 'skipped' : 'notRecoverable',
        reason: '文件内容在执行后被修改，不可恢复', code: 'E_UNDO_CONFLICT',
      }
    }
    return {
      executionItemId: row.id,
      result: outcome.result === 'success' ? 'reverted' : 'failed',
      reason: describeFailure(outcome.message, outcome.errorCode),
      code: outcome.errorCode,
    }
  } catch (error) {
    const failure = isDomainError(error) ? error : mapFileAccessError(error, row.to_path, row.from_path)
    if (!failure) throw error
    return {
      executionItemId: row.id,
      result: 'failed',
      reason: describeFailure(failure.message, failure.code),
      code: failure.code,
    }
  }
}

async function precheckRevert(
  db: Database, ops: FileOps, row: RevertExecutionRow,
): Promise<{ reason: string; code: string } | (FileStat & { contentHash: string })> {
  const current = await ops.statFile(row.to_path)
  if (current === null) {
    return { reason: '整理后的位置找不到文件，可能已改名、移走或删除，无法撤销', code: 'E_TASK_STATE_INVALID' }
  }
  const original = await ops.statFile(row.from_path)
  if (original !== null) {
    return { reason: '原位置已被占用，不覆盖', code: 'E_NAME_CONFLICT' }
  }
  const committed = db
    .prepare(
      "SELECT content_hash FROM journal WHERE execution_item_id = ? AND state = 'committed' ORDER BY seq DESC LIMIT 1",
    )
    .get(row.id) as { content_hash: string | null } | undefined
  if (!committed?.content_hash) {
    return { reason: '缺少原始移动校验值，无法安全撤销', code: 'E_UNDO_CONFLICT' }
  }
  return { size: current.size, mtimeMs: Math.round(current.mtimeMs), contentHash: committed.content_hash }
}
