/** FR-17：清除数据库作业数据，保留配置。此模块无用户文件系统操作。 */

import { type Database, withTransaction } from './db.ts'
import { DomainError } from './errors.ts'

export interface ApplicationDataClearResult {
  tasksCleared: number
  indexDocumentsCleared: number
  cacheEntriesCleared: number
  journalEntriesCleared: number
  databaseCompacted: boolean
  walTruncated: boolean
}

export function clearStoredApplicationData(db: Database): ApplicationDataClearResult {
  if (db.isTransaction ||
      db.prepare("SELECT 1 FROM tasks WHERE status = 'executing' LIMIT 1").get() ||
      db.prepare("SELECT 1 FROM revert_runs WHERE result = 'running' LIMIT 1").get()) {
    throw new DomainError('E_TASK_BUSY', '有整理或撤销操作尚未结束，请先完成操作或核对恢复结果')
  }
  const unresolved = db.prepare(`
    SELECT j.execution_item_id
      FROM journal j
     WHERE j.state IN ('prepare', 'applied', 'unknown')
       AND j.seq = (SELECT MAX(n.seq) FROM journal n WHERE n.execution_item_id = j.execution_item_id)
     LIMIT 1
  `).get()
  if (unresolved) {
    throw new DomainError('E_TASK_STATE_INVALID', '还有未核对的文件操作记录，请先处理异常恢复')
  }

  const secureDelete = db.prepare('PRAGMA secure_delete').get()?.secure_delete
  const previousSecureDelete = secureDelete === 2 ? 'FAST' : secureDelete === 1 ? 'ON' : 'OFF'
  db.exec('PRAGMA secure_delete = ON')
  try {
    const counts = withTransaction(db, () => {
      db.exec('DELETE FROM revert_items; DELETE FROM revert_runs; DELETE FROM execution_items;')
      const tasksCleared = Number(db.prepare('DELETE FROM tasks').run().changes)
      const indexDocumentsCleared = Number(db.prepare('DELETE FROM index_docs').run().changes)
      const cacheEntriesCleared = Number(db.prepare('DELETE FROM model_cache').run().changes)
      const journalEntriesCleared = Number(db.prepare('DELETE FROM journal').run().changes)
      return { tasksCleared, indexDocumentsCleared, cacheEntriesCleared, journalEntriesCleared }
    })
    // 数据已提交，仍分别报告空闲页重写与 WAL 截断是否成功。
    let databaseCompacted = false
    let walTruncated = false
    try {
      db.exec('VACUUM')
      databaseCompacted = true
    } catch {
      // 例如另一连接仍在占用。调用方应提示可重试。
    }
    try {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      walTruncated = checkpoint?.busy === 0 && Number(checkpoint.log) <= 0
    } catch {
      // 截断失败不改变已经提交的逻辑删除结果。
    }
    return { ...counts, databaseCompacted, walTruncated }
  } finally {
    db.exec(`PRAGMA secure_delete = ${previousSecureDelete}`)
  }
}
