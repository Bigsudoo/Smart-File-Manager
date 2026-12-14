/**
 * 启动恢复：把未决事务按物理层事实判定，绝不猜测。
 *
 * 依据 docs/adr/002 §5：
 * - 按「最新状态 × 源/目标/临时文件是否存在 × 哈希」判定；
 * - 能确定已完成的补记 committed，能确定未执行的补写 rolledBack；
 * - 其余一律 unknown，交用户确认（DC-07）；
 * - 只允许删除带本应用临时文件名的残留（RC-S1），不碰用户文件。
 */

import { dirname } from 'node:path'
import { isDomainError, type ErrorCode } from './errors.ts'
import type { FileOps } from './file-ops.ts'
import { isOurTempFile } from './file-ops.ts'
import type { Journal, JournalRow } from './journal.ts'
import { foldPath } from './paths.ts'

export type RecoveryKind = 'completed' | 'rolledBack' | 'kept' | 'unknown'

export interface RecoveryAction {
  executionItemId: string
  kind: RecoveryKind
  reason: string
  /** 恢复过程中实际执行的文件操作，便于审计。 */
  action: string | null
}

export interface RecoveryReport {
  scanned: number
  completed: number
  rolledBack: number
  kept: number
  unknown: number
  actions: RecoveryAction[]
}

/** 已完成（committed）但与物理层不符的记录；只报告，不改写（状态是终态）。 */
export interface RecoveryAnomaly {
  executionItemId: string
  fromPath: string
  toPath: string
  reason: string
}

export interface RecoveryResult extends RecoveryReport {
  anomalies: RecoveryAnomaly[]
}

export class RecoveryService {
  private readonly ops: FileOps
  private readonly journal: Journal

  constructor(ops: FileOps, journal: Journal) {
    this.ops = ops
    this.journal = journal
  }

  async run(): Promise<RecoveryResult> {
    const pending = this.journal.listPending()
    const actions: RecoveryAction[] = []

    for (const item of pending) {
      actions.push(await this.judge(item))
    }
    const anomalies = await this.collectAnomalies()

    return {
      scanned: pending.length,
      completed: actions.filter((item) => item.kind === 'completed').length,
      rolledBack: actions.filter((item) => item.kind === 'rolledBack').length,
      kept: actions.filter((item) => item.kind === 'kept').length,
      unknown: actions.filter((item) => item.kind === 'unknown').length,
      actions,
      anomalies,
    }
  }

  private async judge(item: JournalRow): Promise<RecoveryAction> {
    const from = await this.ops.statFile(item.fromPath)
    const to = await this.ops.statFile(item.toPath)
    const tmp = item.tmpPath ? await this.ops.statFile(item.tmpPath) : null
    const targetHash = to ? await this.ops.hashFile(item.toPath).catch(() => null) : null
    const expected = item.contentHash

    if (item.mode === 'rename') {
      if (item.state === 'prepare') {
        if (from && !to) {
          return await this.rollback(item, '源仍在原处，改名未生效')
        }
        if (!from && to && expected !== null && targetHash === expected) {
          return await this.complete(item, '目标已就位且哈希一致，补记完成')
        }
        return await this.markUnknown(item, '源与目标的组合与任一预期都不符')
      }
      // applied
      if (!from && to && expected !== null && targetHash === expected) {
        return await this.complete(item, 'applied 状态下目标就位，补记完成')
      }
      return await this.markUnknown(item, 'applied 状态下现场无法判定')
    }

    // mode === 'copy'
    if (item.state === 'prepare') {
      if (from && !to && tmp) {
        if (!isOurTempFile(item.tmpPath!)) {
          return await this.markUnknown(item, '临时文件名不属于本应用，拒绝删除')
        }
        // 临时副本可能已是原内容的唯一副本，清理前先确认原版仍在。
        const sourceHash = await this.ops.hashFile(item.fromPath).catch(() => null)
        const current = await this.ops.statFile(item.fromPath)
        if (!expected || sourceHash !== expected || !current ||
            current.size !== from.size || current.mtimeMs !== from.mtimeMs) {
          return await this.markUnknown(item, '源文件已变化或无法核对，保留临时副本待人工复核')
        }
        try {
          await this.ops.unlink(item.tmpPath!)
          return await this.rollback(item, '复制未完成，已清理临时文件，源保持不变')
        } catch (error) {
          return await this.markUnknown(item, `清理临时文件失败：${describe(error)}`)
        }
      }
      if (from && !to && !tmp) {
        return await this.rollback(item, '复制未开始，源保持不变')
      }
      if (!from && to && expected !== null && targetHash === expected) {
        return await this.complete(item, '目标已完整、源已不在，补记完成')
      }
      if (!from && !to && tmp && expected !== null && item.tmpPath) {
        const tmpHash = await this.ops.hashFile(item.tmpPath).catch(() => null)
        if (tmpHash !== expected) {
          return await this.markUnknown(item, '临时文件哈希与预期不一致')
        }
        try {
          await this.ops.ensureDir(dirname(item.toPath))
          await this.ops.renameNoOverwrite(item.tmpPath, item.toPath)
          return await this.complete(item, '临时文件已完整，落位后补记完成')
        } catch (error) {
          return await this.markUnknown(item, `临时文件落位失败：${describe(error)}`)
        }
      }
      return await this.markUnknown(item, '复制阶段的现场与任一预期都不符')
    }

    // applied（跨卷）：目标完整但可能还没删源
    if (to && expected !== null && targetHash === expected) {
      if (from) {
        const sourceHash = await this.ops.hashFile(item.fromPath).catch(() => null)
        const sourceNow = await this.ops.statFile(item.fromPath)
        if (sourceHash !== expected || !sourceNow || sourceNow.size !== from.size || sourceNow.mtimeMs !== from.mtimeMs) {
          return await this.markUnknown(item, '源文件已变化或无法核对，保留源与目标待人工复核')
        }
        try {
          await this.ops.unlink(item.fromPath)
          return await this.complete(item, '目标已校验，补删源文件后完成')
        } catch (error) {
          return await this.markUnknown(item, `补删源文件失败：${describe(error)}`)
        }
      }
      return await this.complete(item, '目标已就位且源已删除，补记完成')
    }

    return await this.markUnknown(item, 'applied 状态下目标缺失或哈希不一致')
  }

  private async rollback(item: JournalRow, reason: string): Promise<RecoveryAction> {
    this.journal.append({
      executionItemId: item.executionItemId,
      op: item.op,
      state: 'rolledBack',
      mode: item.mode,
      fromPath: item.fromPath,
      toPath: item.toPath,
      tmpPath: item.tmpPath,
      contentHash: item.contentHash,
      reason,
      actor: 'recovery',
    })
    return { executionItemId: item.executionItemId, kind: 'rolledBack', reason, action: null }
  }

  private async complete(item: JournalRow, reason: string): Promise<RecoveryAction> {
    if (item.state === 'prepare') {
      // prepare → committed 不是合法迁移（ADR-002 §2.2），先补 applied 再 committed。
      this.journal.append({
        executionItemId: item.executionItemId,
        op: item.op,
        state: 'applied',
        mode: item.mode,
        fromPath: item.fromPath,
        toPath: item.toPath,
        contentHash: item.contentHash,
        reason,
        actor: 'recovery',
      })
    }
    this.journal.append({
      executionItemId: item.executionItemId,
      op: item.op,
      state: 'committed',
      mode: item.mode,
      fromPath: item.fromPath,
      toPath: item.toPath,
      contentHash: item.contentHash,
      reason,
      actor: 'recovery',
    })
    return { executionItemId: item.executionItemId, kind: 'completed', reason, action: null }
  }

  private async markUnknown(item: JournalRow, reason: string): Promise<RecoveryAction> {
    this.journal.append({
      executionItemId: item.executionItemId,
      op: item.op,
      state: 'unknown',
      mode: item.mode,
      fromPath: item.fromPath,
      toPath: item.toPath,
      tmpPath: item.tmpPath,
      contentHash: item.contentHash,
      errorCode: 'E_TASK_STATE_INVALID' as ErrorCode,
      reason,
      actor: 'recovery',
    })
    return { executionItemId: item.executionItemId, kind: 'unknown', reason, action: null }
  }

  /** 已 committed 但物理层不符：只报告，不改写终态（DC-07 的可观测要求）。 */
  private async collectAnomalies(): Promise<RecoveryAnomaly[]> {
    const rows = this.journal.listCommitted().reverse()
    const onward = new Set<string>()
    const anomalies: RecoveryAnomaly[] = []
    for (const row of rows) {
      // 后续已提交的移动或撤销有明确的相同内容凭据，只巡检链条末端。
      if (row.contentHash) {
        const superseded = onward.has(JSON.stringify([foldPath(row.toPath), row.contentHash]))
        onward.add(JSON.stringify([foldPath(row.fromPath), row.contentHash]))
        if (superseded) continue
      }
      const from = await this.ops.statFile(row.fromPath)
      const to = await this.ops.statFile(row.toPath)
      if (from || !to) {
        anomalies.push({
          executionItemId: row.executionItemId,
          fromPath: row.fromPath,
          toPath: row.toPath,
          reason: from ? '记录为已完成，但源文件仍存在' : '记录为已完成，但目标文件不存在',
        })
        continue
      }
      if (row.contentHash) {
        const hash = await this.ops.hashFile(row.toPath).catch(() => null)
        if (hash !== row.contentHash) {
          anomalies.push({
            executionItemId: row.executionItemId,
            fromPath: row.fromPath,
            toPath: row.toPath,
            reason: hash === null ? '记录为已完成，但无法复核目标内容' : '记录为已完成，但目标哈希与日志不一致',
          })
        }
      }
    }
    return anomalies
  }
}

function describe(error: unknown): string {
  if (isDomainError(error)) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}
