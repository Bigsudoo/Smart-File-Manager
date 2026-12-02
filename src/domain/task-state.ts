/** 任务状态持久化与执行抢占（BR-10、DC-02）。事务由工作流入口持有。 */

import type { Database } from './db.ts'
import { DomainError } from './errors.ts'
import type { Exclusions, FileType, ScopeItem, Task, TaskStats } from './types.ts'

export interface TaskRow {
  id: string
  status: string
  range_roots: string
  include_types: string
  exclusions: string
  protected_dir_policy: string
  stats: string
  created_at: string
  started_at: string | null
  finished_at: string | null
}

export function mapTaskRow(row: TaskRow): Task {
  return {
    id: row.id,
    status: row.status as Task['status'],
    rangeRoots: JSON.parse(row.range_roots) as ScopeItem[],
    includeTypes: JSON.parse(row.include_types) as FileType[],
    exclusions: JSON.parse(row.exclusions) as Exclusions,
    protectedDirPolicy: row.protected_dir_policy as 'skip' | 'ask',
    stats: JSON.parse(row.stats) as TaskStats,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

export class TaskState {
  private readonly db: Database

  constructor(db: Database) {
    this.db = db
  }

  insertTask(task: Task): void {
    this.db.prepare(
      `INSERT INTO tasks
       (id, status, range_roots, include_types, exclusions, protected_dir_policy, stats, created_at, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      task.id, task.status, JSON.stringify(task.rangeRoots), JSON.stringify(task.includeTypes),
      JSON.stringify(task.exclusions), task.protectedDirPolicy, JSON.stringify(task.stats),
      task.createdAt, task.startedAt, task.finishedAt,
    )
  }

  requireTask(taskId: string): Task {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined
    if (!row) throw new DomainError('E_TASK_NOT_FOUND', '任务不存在', { taskId })
    return mapTaskRow(row)
  }

  /** FR-17、BR-01：在调用方的事务内删除未执行的整理记录。 */
  deleteUnexecutedTask(taskId: string): { deleted: boolean } {
    const { status } = this.requireTask(taskId)
    if (status === 'executing' || status === 'scanning' || status === 'analyzing') {
      throw new DomainError('E_TASK_BUSY', '该任务正在处理，请等任务结束后再删除整理记录', { taskId, status })
    }

    const execution = this.db.prepare('SELECT 1 FROM execution_items WHERE task_id = ? LIMIT 1').get(taskId)
    // journal 只记录 execution_item_id。没有任务对应的执行项就没有可归属的日志。
    const journal = this.db.prepare(`
      SELECT 1 FROM journal j
      JOIN execution_items e ON e.id = j.execution_item_id
      WHERE e.task_id = ? LIMIT 1
    `).get(taskId)
    if (execution || journal) {
      throw new DomainError('E_TASK_STATE_INVALID', '该任务已有执行记录或事务日志。若需还原文件，请先撤销移动，并保留整理记录。', { taskId })
    }

    this.db.prepare(`
      DELETE FROM journal
      WHERE execution_item_id IN (SELECT id FROM execution_items WHERE task_id = ?)
    `).run(taskId)
    const result = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
    return { deleted: Number(result.changes) === 1 }
  }

  setStatus(taskId: string, status: string, startedAt: string | null): void {
    this.db.prepare('UPDATE tasks SET status = ?, started_at = COALESCE(started_at, ?) WHERE id = ?')
      .run(status, startedAt, taskId)
  }

  claimExecution(taskId: string, fromStates: readonly Task['status'][]): void {
    const placeholders = fromStates.map(() => '?').join(', ')
    const claimed = this.db.prepare(
      `UPDATE tasks SET status = 'executing', started_at = COALESCE(started_at, ?)
       WHERE id = ? AND status IN (${placeholders}) RETURNING id`,
    ).get(null, taskId, ...fromStates)
    if (claimed) return

    const { status } = this.requireTask(taskId)
    if (status === 'executing') throw new DomainError('E_TASK_BUSY', '该任务正在执行中', { taskId })
    const action = fromStates.includes('ready') ? '执行' : '重试'
    throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${status} 不允许${action}`, { status })
  }

  completeScan(taskId: string, stats: TaskStats): void {
    this.db.prepare('UPDATE tasks SET status = ?, stats = ?, finished_at = ? WHERE id = ?')
      .run('ready', JSON.stringify(stats), new Date().toISOString(), taskId)
  }

  failScan(taskId: string): void {
    this.db.prepare("UPDATE tasks SET status = 'cancelled', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), taskId)
  }

  cancelScan(taskId: string, stats: TaskStats): void {
    this.db.prepare("UPDATE tasks SET status = 'cancelled', stats = ?, finished_at = ? WHERE id = ?")
      .run(JSON.stringify(stats), new Date().toISOString(), taskId)
  }

  completeExecution(taskId: string, status: Task['status'], stats: TaskStats, finishedAt: string | null): void {
    this.db.prepare('UPDATE tasks SET status = ?, stats = ?, finished_at = ? WHERE id = ?')
      .run(status, JSON.stringify(stats), finishedAt, taskId)
  }

  completeRevert(taskId: string): void {
    this.db.prepare("UPDATE tasks SET status = 'reverted', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), taskId)
  }
}
