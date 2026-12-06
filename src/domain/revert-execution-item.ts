import type { Database } from './db.ts'
import { isDomainError } from './errors.ts'
import type { MoveTransaction } from './executor.ts'
import { mapFileAccessError, type FileOps } from './file-ops.ts'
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
    const blocked = await precheckRevert(db, ops, row)
    if (blocked) {
      return { executionItemId: row.id, result: mode === 'recoverableOnly' ? 'skipped' : 'notRecoverable', ...blocked }
    }
    const outcome = await transaction.run({
      taskId,
      proposalId: row.proposal_id,
      fromPath: row.to_path,
      toPath: row.from_path,
      executionId: revertId,
      op: 'revertMove',
    })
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
): Promise<{ reason: string; code: string } | null> {
  const current = await ops.statFile(row.to_path)
  if (current === null) {
    return { reason: '目标文件已不存在，无法撤销', code: 'E_TASK_STATE_INVALID' }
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
  if (committed?.content_hash) {
    const hash = await ops.hashFile(row.to_path)
    if (hash !== committed.content_hash) {
      return { reason: '文件内容在执行后被修改，不可恢复', code: 'E_UNDO_CONFLICT' }
    }
  }
  return null
}
