/**
 * 追加式事务日志（JournalEntry）。
 *
 * 依据 docs/adr/002 §2：
 * - 每次状态迁移写一行，不原地更新（J-4）；
 * - 合法迁移固定为 TR-01 ~ TR-07，其余一律拒绝；
 * - committed / rolledBack 是终态，撤销是新事务而不是状态回退。
 *
 * 本模块只负责状态机与持久化；文件操作原语在 MoveTransaction 中实现。
 */

import { randomUUID } from 'node:crypto'
import { DomainError } from './errors.ts'
import type { Database } from './db.ts'

export type JournalState = 'prepare' | 'applied' | 'committed' | 'rolledBack' | 'unknown'
export type JournalOp = 'move' | 'copy' | 'verify' | 'rename' | 'deleteSource' | 'revertMove'
export type JournalMode = 'rename' | 'copy'
export type JournalActor = 'system' | 'user' | 'recovery'

export interface JournalEntryInput {
  executionItemId: string
  op: JournalOp
  state: JournalState
  mode: JournalMode
  fromPath: string
  toPath: string
  tmpPath?: string | null
  contentHash?: string | null
  errorCode?: string | null
  reason?: string | null
  actor?: JournalActor
}

export interface JournalRow {
  id: string
  executionItemId: string
  seq: number
  op: JournalOp
  state: JournalState
  mode: JournalMode
  fromPath: string
  toPath: string
  tmpPath: string | null
  contentHash: string | null
  errorCode: string | null
  reason: string | null
  actor: JournalActor
  createdAt: string
}

/** 合法迁移表，见 ADR-002 §2.2。 `null` 表示首次写入（只允许 prepare）。 */
const LEGAL_TRANSITIONS: Record<JournalState, JournalState[]> = {
  prepare: ['applied', 'rolledBack', 'unknown'],
  applied: ['committed', 'rolledBack', 'unknown'],
  committed: [],
  rolledBack: [],
  unknown: ['committed', 'rolledBack'],
}

export class IllegalTransitionError extends DomainError {
  constructor(from: JournalState | null, to: JournalState) {
    super('E_TASK_STATE_INVALID', `非法的日志状态迁移：${from ?? '(首次)'} → ${to}`, { from, to })
  }
}

export class Journal {
  private readonly db: Database

  constructor(db: Database) {
    this.db = db
  }

  /** 追加一行日志；写入前校验迁移合法性（J-1）。 */
  append(entry: JournalEntryInput): JournalRow {
    const latest = this.latest(entry.executionItemId)
    const from = latest?.state ?? null
    this.assertTransition(from, entry.state, entry.actor ?? 'system')

    const seq = (latest?.seq ?? 0) + 1
    const row: JournalRow = {
      id: randomUUID(),
      executionItemId: entry.executionItemId,
      seq,
      op: entry.op,
      state: entry.state,
      mode: entry.mode,
      fromPath: entry.fromPath,
      toPath: entry.toPath,
      tmpPath: entry.tmpPath ?? null,
      contentHash: entry.contentHash ?? null,
      errorCode: entry.errorCode ?? null,
      reason: entry.reason ?? null,
      actor: entry.actor ?? 'system',
      createdAt: new Date().toISOString(),
    }

    this.db
      .prepare(
        `INSERT INTO journal
         (id, execution_item_id, seq, op, state, mode, from_path, to_path, tmp_path,
          content_hash, error_code, reason, actor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.executionItemId,
        row.seq,
        row.op,
        row.state,
        row.mode,
        row.fromPath,
        row.toPath,
        row.tmpPath,
        row.contentHash,
        row.errorCode,
        row.reason,
        row.actor,
        row.createdAt,
      )

    return row
  }

  private assertTransition(from: JournalState | null, to: JournalState, actor: JournalActor): void {
    if (from === null) {
      if (to !== 'prepare') throw new IllegalTransitionError(null, to)
      return
    }
    // unknown 只能由用户确认消解（ADR-002 TR-07）。
    if (from === 'unknown' && actor !== 'user') {
      throw new IllegalTransitionError(from, to)
    }
    if (!LEGAL_TRANSITIONS[from].includes(to)) {
      throw new IllegalTransitionError(from, to)
    }
  }

  /** 某个执行项的最新状态行。 */
  latest(executionItemId: string): JournalRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM journal WHERE execution_item_id = ? ORDER BY seq DESC LIMIT 1`,
      )
      .get(executionItemId) as Record<string, unknown> | undefined
    return row ? mapRow(row) : null
  }

  /** 一次任务的全部日志，按执行项与序号排列（变更清单数据源）。 */
  listByTask(taskId: string): JournalRow[] {
    const rows = this.db
      .prepare(
        `SELECT j.* FROM journal j
         JOIN execution_items e ON e.id = j.execution_item_id
         WHERE e.task_id = ?
         ORDER BY j.execution_item_id, j.seq`,
      )
      .all(taskId) as Record<string, unknown>[]
    return rows.map(mapRow)
  }

  /** 恢复扫描用：取出所有处于未决状态的执行项最新行。 */
  listPending(): JournalRow[] {
    const rows = this.db
      .prepare(
        `SELECT j.* FROM journal j
         JOIN (SELECT execution_item_id, MAX(seq) AS seq FROM journal GROUP BY execution_item_id) m
           ON m.execution_item_id = j.execution_item_id AND m.seq = j.seq
         WHERE j.state IN ('prepare', 'applied')
         ORDER BY j.created_at`,
      )
      .all() as Record<string, unknown>[]
    return rows.map(mapRow)
  }

  /** 已完成的执行项（用于 DC-07 的物理层一致性巡检）。 */
  listCommitted(): JournalRow[] {
    const rows = this.db
      .prepare(
        `SELECT j.* FROM journal j
         JOIN (SELECT execution_item_id, MAX(seq) AS seq FROM journal GROUP BY execution_item_id) m
           ON m.execution_item_id = j.execution_item_id AND m.seq = j.seq
         WHERE j.state = 'committed'
         ORDER BY j.created_at, j.rowid`,
      )
      .all() as Record<string, unknown>[]
    return rows.map(mapRow)
  }

  countAll(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM journal').get() as { n: number }
    return row.n
  }
}

function mapRow(row: Record<string, unknown>): JournalRow {
  return {
    id: row.id as string,
    executionItemId: row.execution_item_id as string,
    seq: row.seq as number,
    op: row.op as JournalOp,
    state: row.state as JournalState,
    mode: row.mode as JournalMode,
    fromPath: row.from_path as string,
    toPath: row.to_path as string,
    tmpPath: (row.tmp_path as string | null) ?? null,
    contentHash: (row.content_hash as string | null) ?? null,
    errorCode: (row.error_code as string | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    actor: row.actor as JournalActor,
    createdAt: row.created_at as string,
  }
}
