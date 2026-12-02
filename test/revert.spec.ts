/**
 * 撤销（FR-11 / FR-12）：反向事务、哈希核对、窗口与重复撤销。
 *
 * 关键约束：
 * - BR-09：内容被修改或原位置被占用时标 notRecoverable，绝不覆盖；
 * - D-02：超出窗口拒绝；
 * - 同一批次只允许撤销一次。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { Journal } from '../src/domain/journal.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

let workDir: string
let scanRoot: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-revert-work-')
  scanRoot = await makeTempDir('folio-revert-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())

  await touch(scanRoot, '实验一-实验报告.pdf', 'exp-1')
  await touch(scanRoot, '实验二-实验报告.pdf', 'exp-2')
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(scanRoot)
})

async function executeAll(): Promise<{ taskId: string; executionId: string; targets: string[] }> {
  const task = await service.createTask({ rangeRoots: [scanRoot] })
  await scanAndWait(service, task.id)
  const page = service.listProposals(task.id)
  const ids = page.items.map((item) => item.id)
  const targets = page.items.map((item) => item.targetPath)
  service.patchProposals(task.id, [{ op: 'confirm', proposalIds: ids }])
  const report = await service.execute(task.id)
  assert.equal(report.status, 'completed')
  return { taskId: task.id, executionId: report.executionId, targets }
}

describe('撤销成功路径', () => {
  it('文件回到原路径，反向事务写入日志并记录 revert_runs', async () => {
    const before = await snapshotTree(scanRoot)
    const { taskId, executionId } = await executeAll()

    const moved = await snapshotTree(scanRoot)
    assert.notDeepEqual(moved, before)

    const report = await service.revert(taskId, { executionId })
    assert.equal(report.result, 'completed')
    assert.equal(report.items.length, 2)
    assert.ok(report.items.every((item) => item.result === 'reverted'))
    // SRS 5.4：执行撤销后任务进入终态 reverted。
    assert.equal(service.getTask(taskId).status, 'reverted')

    const after = await snapshotTree(scanRoot)
    assert.ok(Object.keys(after).includes(join(scanRoot, '实验一-实验报告.pdf')))
    assert.ok(Object.keys(after).includes(join(scanRoot, '实验二-实验报告.pdf')))

    // 事务类型由 prepare 行的 op 标识（rename / deleteSource 仍记录具体步骤）。
    const reverts = db
      .prepare(
        `SELECT COUNT(*) AS n FROM journal
         WHERE state = 'committed'
           AND execution_item_id IN (SELECT execution_item_id FROM journal WHERE op = 'revertMove' AND state = 'prepare')`,
      )
      .get() as { n: number }
    assert.equal(reverts.n, 2)

    const run = db
      .prepare('SELECT result FROM revert_runs WHERE id = ?')
      .get(report.revertId) as { result: string }
    assert.equal(run.result, 'completed')
  })
})

describe('BR-09：内容变化与占用', () => {
  it('执行后内容被修改：标 notRecoverable，文件不被覆盖', async () => {
    const { taskId, executionId } = await executeAll()
    const target = join(scanRoot, '实验报告', '实验一-实验报告.pdf')
    await touch(scanRoot, '实验报告/实验一-实验报告.pdf', 'USER-EDITED')

    const report = await service.revert(taskId, { executionId })
    const item = report.items[0]!
    assert.equal(item.result, 'notRecoverable')
    assert.equal(item.code, 'E_UNDO_CONFLICT')
    assert.equal(await (await import('node:fs/promises')).readFile(target, 'utf8'), 'USER-EDITED')
  })

  it('原位置被占用：标 notRecoverable，不覆盖原位置文件', async () => {
    const { taskId, executionId } = await executeAll()
    await touch(scanRoot, '实验一-实验报告.pdf', 'OCCUPIED')

    const report = await service.revert(taskId, { executionId })
    const blocked = report.items.find((item) => item.code === 'E_NAME_CONFLICT')
    assert.ok(blocked, '应存在因占用而无法恢复的项')
    assert.equal(blocked.result, 'notRecoverable')

    const content = await (await import('node:fs/promises')).readFile(join(scanRoot, '实验一-实验报告.pdf'), 'utf8')
    assert.equal(content, 'OCCUPIED')

    // 另一个未受影响的文件仍应被撤销
    assert.ok(report.items.some((item) => item.result === 'reverted'))
    assert.equal(report.result, 'partially_completed')
  })
})

describe('批次与窗口约束', () => {
  it('同一批次不能撤销两次', async () => {
    const { taskId, executionId } = await executeAll()
    await service.revert(taskId, { executionId })
    await assert.rejects(service.revert(taskId, { executionId }), { code: 'E_TASK_STATE_INVALID' })
  })

  it('超出撤销窗口返回 E_UNDO_WINDOW_EXPIRED（D-02）', async () => {
    const { taskId, executionId } = await executeAll()
    const old = new Date(Date.now() - 3 * 24 * 3600_000).toISOString()
    db.prepare('UPDATE execution_items SET finished_at = ? WHERE task_id = ?').run(old, taskId)

    await assert.rejects(service.revert(taskId, { executionId }), { code: 'E_UNDO_WINDOW_EXPIRED' })
  })

  it('不存在的批次返回 E_INVALID_ARGUMENT', async () => {
    const { taskId } = await executeAll()
    await assert.rejects(service.revert(taskId, { executionId: 'nope' }), { code: 'E_INVALID_ARGUMENT' })
  })

  it('recoverableOnly 模式：不可恢复项标 skipped 而不是 notRecoverable', async () => {
    const { taskId, executionId } = await executeAll()
    await touch(scanRoot, '实验报告/实验一-实验报告.pdf', 'EDITED')

    const report = await service.revert(taskId, { executionId, mode: 'recoverableOnly' })
    const skipped = report.items.find((item) => item.result === 'skipped')
    assert.ok(skipped, '可恢复模式下不可恢复项应为 skipped')
    assert.equal(report.result, 'partially_completed')
  })
})
