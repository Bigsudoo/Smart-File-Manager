/** 只读接口：执行批次、事务日志、撤销记录。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService
const roots: string[] = []

beforeEach(async () => {
  workDir = await makeTempDir('folio-read-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  for (const root of roots.splice(0)) await cleanup(root)
})

async function executedTask(): Promise<{ taskId: string; executionId: string; revertId: string }> {
  const root = await makeTempDir('folio-read-root-')
  roots.push(root)
  await touch(root, '实验一.txt', '实验内容')
  const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
  await scanAndWait(service, task.id)
  const proposals = service.listProposals(task.id).items
  service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
  const report = await service.execute(task.id)
  const revert = await service.revert(task.id, { executionId: report.executionId })
  return { taskId: task.id, executionId: report.executionId, revertId: revert.revertId }
}

describe('只读查询接口', () => {
  it('getExecution 返回批次明细', async () => {
    const { taskId, executionId } = await executedTask()
    const report = service.getExecution(taskId, executionId)
    assert.equal(report.executionId, executionId)
    assert.equal(report.counts.success, 1)
    assert.equal(report.items.length, 1)
    assert.equal(report.items[0]?.fromPath.endsWith('实验一.txt'), true)
    assert.equal(report.items[0]?.result, 'success')
  })

  it('listJournal 返回 prepare/committed 日志', async () => {
    const { taskId } = await executedTask()
    const page = service.listJournal(taskId, 100)
    assert.ok(page.items.length >= 2)
    const states = new Set(page.items.map((item) => item.state))
    assert.ok(states.has('prepare'))
    assert.ok(states.has('committed'))
    assert.equal(page.nextCursor, null)
  })

  it('getRevert 返回撤销记录', async () => {
    const { taskId, revertId } = await executedTask()
    const report = service.getRevert(taskId, revertId)
    assert.equal(report.revertId, revertId)
    assert.equal(report.result, 'completed')
    assert.ok(report.items.length >= 1)
    assert.equal(report.items[0]?.result, 'reverted')
  })

  it('未知执行批次 / 撤销记录返回 E_TASK_NOT_FOUND', async () => {
    const { taskId } = await executedTask()
    assert.throws(() => service.getExecution(taskId, 'missing'), { code: 'E_TASK_NOT_FOUND' })
    assert.throws(() => service.getRevert(taskId, 'missing'), { code: 'E_TASK_NOT_FOUND' })
  })
})
