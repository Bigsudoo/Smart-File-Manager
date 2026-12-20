import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { relative } from 'node:path'
import { test } from 'node:test'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { TaskState } from '../src/domain/task-state.ts'
import { createDispatcher } from '../src/main/dispatch.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

async function withTask(
  run: (fixture: { db: Database; service: TaskService; root: string; taskId: string }) => Promise<void>,
): Promise<void> {
  const root = await makeTempDir('folio-delete-task-')
  const db = openDatabase(':memory:')
  try {
    const service = new TaskService(db, fakePolicy())
    await touch(root, '实验一-实验报告.txt')
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    await run({ db, service, root, taskId: task.id })
  } finally {
    db.close()
    await cleanup(root)
  }
}

function count(db: Database, sql: string, ...args: string[]): number {
  const row = db.prepare(sql).get(...args) as { total: number }
  return row.total
}

test('删除未执行的整理记录级联清理任务数据和日志，真实文件属性保持原样（FR-17、BR-01）', () =>
  withTask(async ({ db, service, root, taskId }) => {
    const [proposal] = service.listProposals(taskId).items
    assert.ok(proposal)
    await touch(root, relative(root, proposal.targetPath), 'existing content')
    assert.ok((await service.detectConflicts(taskId)).unresolved > 0)
    const tables = ['tasks', 'scope_items', 'files', 'proposals', 'conflicts']
    for (const table of tables) assert.ok(count(db, 'SELECT COUNT(*) AS total FROM ' + table) > 0, table)
    const before = await snapshotTree(root)
    const rootMtime = (await stat(root)).mtimeMs

    const invoke = createDispatcher(service)
    db.exec(`
      CREATE TEMP TRIGGER reject_task_delete BEFORE DELETE ON tasks
      BEGIN SELECT RAISE(ABORT, '模拟任务删除写入失败'); END
    `)
    const failed = await invoke('DELETE /v1/tasks/' + taskId)
    assert.equal(failed.status, 500)
    assert.equal((failed.body as { code: string }).code, 'E_INTERNAL')
    assert.equal(db.isTransaction, false)
    for (const table of tables) assert.ok(count(db, 'SELECT COUNT(*) AS total FROM ' + table) > 0, table)
    db.exec('DROP TRIGGER reject_task_delete')

    const result = await invoke('DELETE /v1/tasks/' + taskId)
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { deleted: true })
    assert.equal((await invoke('DELETE /v1/tasks/' + taskId)).status, 404)
    assert.throws(() => service.getScanJob(taskId), { code: 'E_TASK_NOT_FOUND' })
    for (const table of tables) assert.equal(count(db, 'SELECT COUNT(*) AS total FROM ' + table), 0, table)
    assert.equal(count(db, 'SELECT COUNT(*) AS total FROM journal'), 0)
    assert.deepEqual(await snapshotTree(root), before)
    assert.equal((await stat(root)).mtimeMs, rootMtime)
  }),
)

test('拒绝删除执行过的整理，保留移动记录、事务日志和文件（FR-17、BR-01）', () =>
  withTask(async ({ db, service, root, taskId }) => {
    const ids = service.listProposals(taskId).items.map((item) => item.id)
    service.patchProposals(taskId, [{ op: 'confirm', proposalIds: ids }])
    assert.equal((await service.execute(taskId)).status, 'completed')
    const journalCount = 'SELECT COUNT(*) AS total FROM journal j JOIN execution_items e ON e.id = j.execution_item_id WHERE e.task_id = ?'
    const beforeJournal = count(db, journalCount, taskId)
    const beforeFiles = await snapshotTree(root)
    assert.ok(beforeJournal > 0)
    assert.throws(() => service.deleteTask(taskId), { code: 'E_TASK_STATE_INVALID' })
    assert.equal(service.getTask(taskId).status, 'completed')
    assert.equal(count(db, journalCount, taskId), beforeJournal)
    assert.deepEqual(await snapshotTree(root), beforeFiles)
    new TaskState(db).setStatus(taskId, 'executing', null)
    assert.throws(() => service.deleteTask(taskId), { code: 'E_TASK_BUSY' })
  }),
)

test('拒绝删除仍在扫描、分析或执行中的整理（BR-10）', () =>
  withTask(async ({ db, service, root, taskId }) => {
    const taskState = new TaskState(db)
    for (const status of ['analyzing', 'executing']) {
      taskState.setStatus(taskId, status, null)
      assert.throws(() => service.deleteTask(taskId), { code: 'E_TASK_BUSY' })
    }

    const scanning = await service.createTask({ rangeRoots: [root] })
    service.startScan(scanning.id)
    assert.throws(() => service.deleteTask(scanning.id), { code: 'E_TASK_BUSY' })
    service.cancelScan(scanning.id)
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline && service.getScanJob(scanning.id).status === 'cancelling') {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    assert.equal(service.getScanJob(scanning.id).status, 'cancelled')
  }),
)

test('FR-17：只有未执行的待确认任务能删除，执行后即使计数归零仍保留', () =>
  withTask(async ({ db, service, taskId }) => {
    assert.equal(service.getTask(taskId).hasExecutionHistory, false)
    const set = db.prepare('UPDATE tasks SET status = ? WHERE id = ?')
    for (const status of ['draft', 'authorized', 'cancelled', 'completed', 'reverted']) {
      set.run(status, taskId)
      assert.throws(() => service.deleteTask(taskId), { code: 'E_TASK_STATE_INVALID' })
    }
    set.run('ready', taskId)
    const stats = JSON.stringify(service.getTask(taskId).stats)
    service.patchProposals(taskId, [{ op: 'confirm', proposalIds: service.listProposals(taskId).items.map(p => p.id) }])
    await service.execute(taskId)
    db.prepare("UPDATE tasks SET status = 'ready', stats = ? WHERE id = ?").run(stats, taskId)
    assert.equal(service.listTasks().items[0]?.hasExecutionHistory, true)
    assert.throws(() => service.deleteTask(taskId), { code: 'E_TASK_STATE_INVALID' })
    assert.ok(service.listExecutions(taskId).items.length)
  }))
