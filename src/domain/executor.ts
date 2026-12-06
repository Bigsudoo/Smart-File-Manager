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
import type { Database } from './db.ts'
import { DomainError, isDomainError, type ErrorCode } from './errors.ts'
import { mapFileAccessError, type FileOps } from './file-ops.ts'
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
    const sourceStat = await this.ops.statFile(input.fromPath)
    if (sourceStat === null) {
      throw new DomainError('E_TASK_STATE_INVALID', '源文件不存在或不是普通文件', {
        fromPath: input.fromPath,
      })
    }

    const mode: JournalMode =
      parse(input.fromPath).root.toLowerCase() === parse(input.toPath).root.toLowerCase() ? 'rename' : 'copy'
    const executionItemId = randomUUID()
    const contentHash = await this.ops.hashFile(input.fromPath)
    const tmpPath = mode === 'copy' ? this.ops.tempNameFor(input.toPath) : null

    this.journal.append({
      executionItemId,
      op: input.op ?? 'move',
      state: 'prepare',
      mode,
      fromPath: input.fromPath,
      toPath: input.toPath,
      tmpPath,
      contentHash,
    })

    if (this.hooks.afterPrepare) {
      await this.hooks.afterPrepare({ mode, fromPath: input.fromPath, toPath: input.toPath })
    }

    try {
      await this.hooks.beforeApply?.(input)
      if (mode === 'rename') {
        await this.runRename(executionItemId, input, contentHash)
      } else {
        await this.runCopy(executionItemId, input, contentHash, tmpPath!)
      }
      return this.finish(input, executionItemId, mode, 'success', null, null)
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error
      const failure = isDomainError(error) ? error : mapFileAccessError(error, input.fromPath, input.toPath)
      if (!failure) throw error
      // 文件操作失败：只要源文件未被改动，就可以安全回滚（ADR-002 §3）。
      this.journal.append({
        executionItemId,
        op: 'move',
        state: 'rolledBack',
        mode,
        fromPath: input.fromPath,
        toPath: input.toPath,
        tmpPath,
        contentHash,
        errorCode: failure.code,
        reason: failure.message,
      })
      return this.finish(input, executionItemId, mode, 'failed', failure.code, failure.message)
    }
  }

  private async runRename(executionItemId: string, input: ExecuteInput, hash: string): Promise<void> {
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
      return
    }

    // 复核不通过属于"现场与预期不符"，按 DC-07 标 unknown，不自动再动文件。
    this.journal.append({
      executionItemId,
      op: 'rename',
      state: 'unknown',
      mode: 'rename',
      fromPath: input.fromPath,
      toPath: input.toPath,
      contentHash: hash,
      reason: '改名后复核未通过：目标缺失、源仍存在或哈希不一致',
    })
  }

  private async runCopy(executionItemId: string, input: ExecuteInput, hash: string, tmpPath: string): Promise<void> {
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
      this.journal.append({
        executionItemId,
        op: 'rename',
        state: 'unknown',
        mode: 'copy',
        fromPath: input.fromPath,
        toPath: input.toPath,
        contentHash: hash,
        reason: '落位后复核未通过：目标缺失或哈希不一致',
      })
      return
    }

    if (this.hooks.beforeDeleteSource) await this.hooks.beforeDeleteSource(input)

    try {
      await this.ops.unlink(input.fromPath)
      await this.ops.flushDirectory(parse(input.toPath).dir)
    } catch (error) {
      const code = isDomainError(error) ? error.code : 'E_INTERNAL'
      this.journal.append({
        executionItemId,
        op: 'deleteSource',
        state: 'unknown',
        mode: 'copy',
        fromPath: input.fromPath,
        toPath: input.toPath,
        contentHash: hash,
        errorCode: code,
        reason: '目标已就位但删除源文件失败，源与目标同时存在，需人工确认',
      })
      return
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
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
