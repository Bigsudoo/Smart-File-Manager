/**
 * 记录页（FR-15）：任务列表与执行批次/变更清单。
 *
 * 重点：
 * - 任务列表按创建时间倒序、支持状态过滤；
 * - 执行批次包含逐项结果与撤销记录；
 * - 撤销事务自身不冒充“整理批次”（execution_id = revertId 的行必须被排除）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-records-work-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

async function makeRoot(files: string[]): Promise<string> {
  const root = await makeTempDir('folio-records-scan-')
  for (const name of files) await touch(root, name, `content-${name}`)
  return root
}

describe('listTasks', () => {
  it('按创建时间倒序返回，并支持状态过滤', async () => {
    const rootA = await makeRoot(['实验一.pdf'])
    const rootB = await makeRoot(['课件一.pptx'])
    try {
      const taskA = await service.createTask({ rangeRoots: [rootA] })
      await scanAndWait(service, taskA.id)
      const taskB = await service.createTask({ rangeRoots: [rootB] })

      const all = service.listTasks({ limit: 10 })
      assert.equal(all.nextCursor, null)
      assert.ok(all.items.length >= 2)
      assert.equal(all.items[0]?.id, taskB.id, '最新任务应排在最前')
      assert.ok(all.items.some((task) => task.id === taskA.id))

      const ready = service.listTasks({ status: 'ready' })
      assert.deepEqual(ready.items.map((task) => task.id), [taskA.id])

      const authorized = service.listTasks({ status: 'authorized' })
      assert.ok(authorized.items.some((task) => task.id === taskB.id))
      assert.ok(!authorized.items.some((task) => task.id === taskA.id))

      assert.equal(service.listTasks({ limit: 1 }).items.length, 1)
    } finally {
      await cleanup(rootA)
      await cleanup(rootB)
    }
  })
})

describe('listExecutions', () => {
  it('没有执行批次时返回空列表', async () => {
    const root = await makeRoot(['实验一.pdf'])
    try {
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      assert.deepEqual(service.listExecutions(task.id).items, [])
    } finally {
      await cleanup(root)
    }
  })

  it('执行后返回逐项结果，撤销后挂上撤销记录且不重复计批次', async () => {
    const root = await makeRoot(['实验一.pdf'])
    try {
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
      const report = await service.execute(task.id)

      const before = service.listExecutions(task.id)
      assert.equal(before.items.length, 1)
      const batch = before.items[0]!
      assert.equal(batch.executionId, report.executionId)
      assert.equal(batch.status, 'completed')
      assert.deepEqual(batch.counts, { success: proposals.length, failed: 0 })
      assert.equal(batch.items.length, proposals.length)
      assert.equal(batch.revert, null)
      assert.ok(batch.items.every((item) => item.result === 'success'))
      assert.ok(batch.items.every((item) => item.fromPath.startsWith(root)))
      assert.ok(batch.finishedAt !== null)

      await service.revert(task.id, { executionId: report.executionId })
      const after = service.listExecutions(task.id)
      assert.equal(after.items.length, 1, '撤销事务不应冒充第二个整理批次')
      assert.equal(after.items[0]!.revert?.result, 'completed')
      assert.equal(service.getTask(task.id).status, 'reverted')
    } finally {
      await cleanup(root)
    }
  })

  it('未知任务返回 E_TASK_NOT_FOUND', () => {
    assert.throws(() => service.listExecutions('missing-task'), { code: 'E_TASK_NOT_FOUND' })
  })
})
