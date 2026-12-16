/**
 * 同卷 / 跨卷移动事务。
 *
 * 严格按 docs/adr/002 §3、§4 的时序执行：
 *   同卷：prepare → 改名 → applied → 复核 → committed
 *   跨卷：prepare → 复制 → 刷新 → 校验 → 落位改名 → applied → 删源 → committed
 *
 * 任何一步失败都写 rolledBack 并带错误码（BR-11）；
 * 复核不通过写 unknown，绝不自动"修复"（DC-07）。
 */

import { randomUUID } from 'node:crypto'
import { dirname, parse } from 'node:path'
import { withTransaction, type Database } from './db.ts'
import { DomainError, isDomainError, type ErrorCode } from './errors.ts'
import { mapFileAccessError, mapFsError, type FileOps, type FileStat } from './file-ops.ts'
import type { Journal, JournalMode } from './journal.ts'

/** 测试用：模拟进程在此刻崩溃（不写任何后续日志）。 */
export class SimulatedCrash extends Error {
  readonly stage: string

  constructor(stage: string) {
    super(`模拟崩溃于 ${stage}`)
    this.name = 'SimulatedCrash'
    this.stage = stage
  }
}

export interface ExecutorHooks {
  afterPrepare?: (ctx: { mode: JournalMode; fromPath: string; toPath: string }) => Promise<void>
  beforeApply?: (ctx: { fromPath: string; toPath: string }) => Promise<void>
  afterRename?: (ctx: { fromPath: string; toPath: string }) => Promise<void>
  afterCopy?: (ctx: { tmpPath: string }) => Promise<void>
  afterVerify?: (ctx: { tmpPath: string; hash: string }) => Promise<void>
  afterApplied?: (ctx: { fromPath: string; toPath: string }) => Promise<void>
  beforeDeleteSource?: (ctx: { fromPath: string; toPath: string }) => Promise<void>
}

export interface ExecuteInput {
  taskId: string
  proposalId: string
  fromPath: string
  toPath: string
  /** 执行批次标识；撤销产生的执行项写入撤销批次 id。 */
  executionId?: string | null
  expectedSource?: FileStat & { contentHash: string | null }
  /** 事务类型：正向整理为 move，撤销为 revertMove（ADR-002 §5.5）。 */
  op?: 'move' | 'revertMove'
}

export interface ExecuteResult {
  executionItemId: string
  mode: JournalMode
  result: 'success' | 'failed'
  errorCode: ErrorCode | null
  message: string | null
}

function executionFailure(error: unknown, input: ExecuteInput): DomainError | null {
  if (isDomainError(error)) return error
  if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
    return mapFsError(error, input.fromPath, input.toPath)
  }
  return mapFileAccessError(error, input.fromPath, input.toPath)
}

export class MoveTransaction {
  private readonly db: Database
  private readonly ops: FileOps
  private readonly journal: Journal
  private readonly hooks: ExecutorHooks

  constructor(db: Database, ops: FileOps, journal: Journal, hooks: ExecutorHooks = {}) {
    this.db = db
    this.ops = ops
    this.journal = journal
    this.hooks = hooks
  }

  async run(input: ExecuteInput): Promise<ExecuteResult> {
    const mode: JournalMode =
      parse(input.fromPath).root.toLowerCase() === parse(input.toPath).root.toLowerCase() ? 'rename' : 'copy'
    const executionItemId = randomUUID()
    let contentHash: string
    try {
      await this.checkSource(input)
      contentHash = await this.ops.hashFile(input.fromPath)
      if (input.expectedSource && input.expectedSource.contentHash !== contentHash) {
        throw new DomainError('E_SOURCE_CHANGED', '文件内容已变化或缺少扫描哈希，请重新扫描并确认')
      }
      if (input.expectedSource) await this.checkSource(input)
    } catch (error) {
      const failure = executionFailure(error, input)
      if (!failure) throw error
      return this.finish(input, executionItemId, mode, 'failed', failure.code, failure.message)
    }
    const tmpPath = mode === 'copy' ? this.ops.tempNameFor(input.toPath) : null

    withTransaction(this.db, () => {
      this.db.prepare(`INSERT INTO execution_items (id, task_id, proposal_id, execution_id, from_path, to_path, result)
        VALUES (?, ?, ?, ?, ?, ?, 'pending')`)
        .run(executionItemId, input.taskId, input.proposalId, input.executionId ?? null, input.fromPath, input.toPath)
      this.journal.append({
        executionItemId, op: input.op ?? 'move', state: 'prepare', mode,
        fromPath: input.fromPath, toPath: input.toPath, tmpPath, contentHash,
      })
    })

    if (this.hooks.afterPrepare) {
      await this.hooks.afterPrepare({ mode, fromPath: input.fromPath, toPath: input.toPath })
    }

    try {
      await this.hooks.beforeApply?.(input)
      if (input.expectedSource) await this.checkSource(input)
      const unknown = mode === 'rename'
        ? await this.runRename(executionItemId, input, contentHash)
        : await this.runCopy(executionItemId, input, contentHash, tmpPath!)
      return unknown
        ? this.finish(input, executionItemId, mode, 'failed', 'E_MOVE_STATE_UNKNOWN', unknown)
        : this.finish(input, executionItemId, mode, 'success', null, null)
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error
      const failure = executionFailure(error, input)
      if (!failure) throw error
      const applied = this.journal.latest(executionItemId)?.state === 'applied'
      const code = applied ? 'E_MOVE_STATE_UNKNOWN' : failure.code
      const message = applied ? `已执行文件操作，但无法核对结果：${failure.message}` : failure.message
      this.journal.append({
        executionItemId,
        op: 'move',
        state: applied ? 'unknown' : 'rolledBack',
        mode,
        fromPath: input.fromPath,
        toPath: input.toPath,
        tmpPath,
        contentHash,
        errorCode: code,
        reason: message,
      })
      return this.finish(input, executionItemId, mode, 'failed', code, message)
    }
  }

  private async checkSource(input: ExecuteInput): Promise<void> {
    const source = await this.ops.statFile(input.fromPath)
    if (!source) throw new DomainError('E_TASK_STATE_INVALID', '源文件不存在或不是普通文件', { fromPath: input.fromPath })
    const expected = input.expectedSource
    if (expected && (source.size !== expected.size || Math.round(source.mtimeMs) !== expected.mtimeMs)) {
      throw new DomainError('E_SOURCE_CHANGED', '源文件自扫描后已变化，请重新扫描并确认', { fromPath: input.fromPath })
    }
  }

  private async runRename(executionItemId: string, input: ExecuteInput, hash: string): Promise<string | null> {
    await this.ops.ensureDir(dirname(input.toPath))
    await this.ops.renameNoOverwrite(input.fromPath, input.toPath)
    if (this.hooks.afterRename) await this.hooks.afterRename(input)

    this.journal.append({
      executionItemId,
      op: 'rename',
      state: 'applied',
      mode: 'rename',
      fromPath: input.fromPath,
      toPath: input.toPath,
      contentHash: hash,
    })

    if (this.hooks.afterApplied) await this.hooks.afterApplied(input)

    const target = await this.ops.statFile(input.toPath)
    const targetHash = target ? await this.ops.hashFile(input.toPath) : null
    const source = await this.ops.statFile(input.fromPath)

    if (target && targetHash === hash && source === null) {
      this.journal.append({
        executionItemId,
        op: 'rename',
        state: 'committed',
        mode: 'rename',
        fromPath: input.fromPath,
        toPath: input.toPath,
        contentHash: hash,
      })
      return null
    }

    // 复核不通过属于"现场与预期不符"，按 DC-07 标 unknown，不自动再动文件。
    const reason = '改名后复核未通过：目标缺失、源仍存在或哈希不一致'
    this.journal.append({
      executionItemId,
      op: 'rename',
      state: 'unknown',
      mode: 'rename',
      fromPath: input.fromPath,
      toPath: input.toPath,
      contentHash: hash,
      errorCode: 'E_MOVE_STATE_UNKNOWN',
      reason,
    })
    return reason
  }

  private async runCopy(executionItemId: string, input: ExecuteInput, hash: string, tmpPath: string): Promise<string | null> {
    await this.ops.copyFile(input.fromPath, tmpPath)
    if (this.hooks.afterCopy) await this.hooks.afterCopy({ tmpPath })

    await this.ops.flushFile(tmpPath)
    const copiedHash = await this.ops.hashFile(tmpPath)
    if (this.hooks.afterVerify) await this.hooks.afterVerify({ tmpPath, hash: copiedHash })

    if (copiedHash !== hash) {
      // 内容不一致：删除临时文件，源保持原样，回滚。
      await this.ops.unlink(tmpPath)
      throw new DomainError('E_HASH_MISMATCH', '复制后哈希校验不一致', { from: input.fromPath, tmp: tmpPath })
    }

    await this.ops.renameNoOverwrite(tmpPath, input.toPath)
    this.journal.append({
      executionItemId,
      op: 'rename',
      state: 'applied',
      mode: 'copy',
      fromPath: input.fromPath,
      toPath: input.toPath,
      tmpPath,
      contentHash: hash,
    })
    if (this.hooks.afterApplied) await this.hooks.afterApplied(input)

    const target = await this.ops.statFile(input.toPath)
    const targetHash = target ? await this.ops.hashFile(input.toPath) : null
    if (!target || targetHash !== hash) {
      const reason = '落位后复核未通过：目标缺失或哈希不一致'
      this.journal.append({
        executionItemId,
        op: 'rename',
        state: 'unknown',
        mode: 'copy',
        fromPath: input.fromPath,
        toPath: input.toPath,
        contentHash: hash,
        errorCode: 'E_MOVE_STATE_UNKNOWN',
        reason,
      })
      return reason
    }

    if (this.hooks.beforeDeleteSource) await this.hooks.beforeDeleteSource(input)

    try {
      if (await this.ops.hashFile(input.fromPath) !== hash) {
        throw new DomainError('E_SOURCE_CHANGED', '复制后源文件已变化，保留两侧文件')
      }
      if (input.expectedSource) await this.checkSource(input)
      await this.ops.unlink(input.fromPath)
      await this.ops.flushDirectory(parse(input.toPath).dir)
    } catch (error) {
      const code = isDomainError(error) ? error.code : 'E_INTERNAL'
      const reason = '目标已就位，但无法确认删除源文件或完成刷新，需人工核对'
      this.journal.append({
        executionItemId,
        op: 'deleteSource',
        state: 'unknown',
        mode: 'copy',
        fromPath: input.fromPath,
        toPath: input.toPath,
        contentHash: hash,
        errorCode: code,
        reason,
      })
      return reason
    }

    this.journal.append({
      executionItemId,
      op: 'deleteSource',
      state: 'committed',
      mode: 'copy',
      fromPath: input.fromPath,
      toPath: input.toPath,
      contentHash: hash,
    })
    return null
  }

  private finish(
    input: ExecuteInput,
    executionItemId: string,
    mode: JournalMode,
    result: 'success' | 'failed',
    errorCode: ErrorCode | null,
    message: string | null,
  ): ExecuteResult {
    this.db
      .prepare(
        `INSERT INTO execution_items (id, task_id, proposal_id, execution_id, from_path, to_path, result, error_code, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET result = excluded.result, error_code = excluded.error_code, finished_at = excluded.finished_at
         WHERE execution_items.result = 'pending'`,
      )
      .run(
        executionItemId,
        input.taskId,
        input.proposalId,
        input.executionId ?? null,
        input.fromPath,
        input.toPath,
        result,
        errorCode,
        new Date().toISOString(),
      )

    return { executionItemId, mode, result, errorCode, message }
  }
}
