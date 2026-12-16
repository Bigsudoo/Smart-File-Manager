import assert from 'node:assert/strict'
import { link, mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { clearStoredApplicationData } from '../src/domain/application-data.ts'
import { openDatabase } from '../src/domain/db.ts'
import { Journal } from '../src/domain/journal.ts'
import { clearApplicationLogs } from '../src/domain/application-logs.ts'
import { cleanup, makeTempDir, seedConfirmedProposal, touch } from './helpers.ts'

test('全局清除删除应用数据但保留设置和已整理文件（FR-17）', async (t) => {
  const root = await makeTempDir('folio-clear-data-')
  const db = openDatabase(join(root, 'folio.db'))
  t.after(async () => { db.close(); await cleanup(root) })

  const toPath = await touch(root, '整理后/课件.txt', '保留这个文件')
  const fromPath = join(root, '课件.txt')
  const { taskId, proposalId } = seedConfirmedProposal(db, { fromPath, toPath })
  const now = new Date().toISOString()
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('marker', 'preserve')
  db.prepare('INSERT INTO model_cache (cache_key, prompt_version, payload, created_at) VALUES (?, ?, ?, ?)')
    .run('cache-key', '1', 'cached', now)
  db.prepare(`INSERT INTO index_docs (id, root, path, name, file_type, size, mtime_ms, snippet, updated_at)
      VALUES ('index-id', ?, ?, '课件.txt', 'document', 1, 1, 'searchable', ?)`).run(root, toPath, now)
  db.prepare(`INSERT INTO execution_items (id, task_id, proposal_id, from_path, to_path, result, finished_at)
      VALUES ('item-id', ?, ?, ?, ?, 'success', ?)`).run(taskId, proposalId, fromPath, toPath, now)
  db.prepare(`INSERT INTO revert_runs (id, task_id, execution_id, mode, result, started_at)
      VALUES ('run-id', ?, 'batch-id', 'recoverableOnly', 'completed', ?)`).run(taskId, now)
  db.exec("INSERT INTO revert_items (id, revert_run_id, execution_item_id, result) VALUES ('revert-id', 'run-id', 'item-id', 'reverted')")
  const entry = { executionItemId: 'item-id', mode: 'rename', op: 'move', fromPath, toPath } as const
  const journal = new Journal(db)
  journal.append({ ...entry, state: 'prepare' })
  journal.append({ ...entry, state: 'applied' })
  journal.append({ ...entry, state: 'committed' })

  assert.deepEqual(clearStoredApplicationData(db), {
    tasksCleared: 1, indexDocumentsCleared: 1, cacheEntriesCleared: 1, journalEntriesCleared: 3,
    databaseCompacted: true, walTruncated: true,
  })
  for (const table of ['tasks', 'files', 'proposals', 'execution_items', 'revert_items', 'revert_runs', 'journal', 'index_docs', 'model_cache']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 0, table)
  }
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'marker'").get()?.value, 'preserve')
  assert.equal(await readFile(toPath, 'utf8'), '保留这个文件')
  assert.equal((await stat(join(root, 'folio.db-wal'))).size, 0)
})

for (const state of ['prepare', 'applied', 'unknown'] as const) {
  test(`拒绝清除仍处于 ${state} 的事务证据`, (t) => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    const entry = { executionItemId: 'pending', op: 'move', mode: 'rename', fromPath: 'before', toPath: 'after' } as const
    const journal = new Journal(db)
    journal.append({ ...entry, state: 'prepare' })
    if (state !== 'prepare') journal.append({ ...entry, state })

    assert.throws(() => clearStoredApplicationData(db), { code: 'E_TASK_STATE_INVALID' })
    assert.equal(journal.latest(entry.executionItemId)?.state, state)
  })
}

test('任务正在执行时，即使尚无事务日志也不能清除记录', (t) => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  seedConfirmedProposal(db, { fromPath: 'before', toPath: 'after' })
  db.exec("UPDATE tasks SET status = 'executing'")

  assert.throws(() => clearStoredApplicationData(db), { code: 'E_TASK_BUSY' })
  assert.equal(db.prepare('SELECT status FROM tasks').get()?.status, 'executing')
})

test('其他连接持有快照时仍提交删除，并报告 WAL 未清空', async (t) => {
  const root = await makeTempDir('folio-clear-wal-')
  const path = join(root, 'folio.db')
  const db = openDatabase(path)
  t.after(async () => { db.close(); await cleanup(root) })
  seedConfirmedProposal(db, { fromPath: 'before', toPath: 'after' })
  db.exec('PRAGMA busy_timeout = 0; PRAGMA secure_delete = FAST;')
  const reader = new DatabaseSync(path, { readOnly: true })

  try {
    reader.exec('BEGIN')
    assert.equal(reader.prepare('SELECT COUNT(*) AS count FROM tasks').get()?.count, 1)
    const result = clearStoredApplicationData(db)
    assert.equal(result.tasksCleared, 1)
    assert.equal(result.walTruncated, false)
    assert.equal(db.prepare('PRAGMA secure_delete').get()?.secure_delete, 2)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks').get()?.count, 0)
  } finally {
    reader.close()
  }

  assert.equal(clearStoredApplicationData(db).walTruncated, true)
})

test('BR-03：同名日志为硬链接时不得清空用户文件', async (t) => {
  const root = await makeTempDir('folio-log-link-')
  t.after(async () => cleanup(root))
  const source = await touch(root, '资料.txt', '保留')
  await link(source, join(root, 'startup.log'))
  assert.deepEqual(await clearApplicationLogs(root), { cleared: [], failed: ['startup.log'] })
  assert.equal(await readFile(source, 'utf8'), '保留')
})

test('只清除指定应用日志并报告无法清除的同名目录', async (t) => {
  const root = await makeTempDir('folio-clear-logs-')
  t.after(async () => cleanup(root))
  const startupLog = await touch(root, 'startup.log', '启动数据')
  const otherLog = await touch(root, 'export.log', '用户文件')
  const timingDir = join(root, 'scan-timing.log')
  await mkdir(timingDir)
  const nestedFile = await touch(timingDir, '保留.txt', '不是应用日志')

  assert.deepEqual(await clearApplicationLogs(root), { cleared: ['startup.log'], failed: ['scan-timing.log'] })
  assert.equal((await stat(startupLog)).size, 0)
  assert.equal(await readFile(otherLog, 'utf8'), '用户文件')
  assert.equal(await readFile(nestedFile, 'utf8'), '不是应用日志')
})
