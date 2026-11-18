/** D-03 拆批：超过单批上限时任务保持 ready，可继续下一批。 */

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
  workDir = await makeTempDir('folio-split-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
  service.patchSettings({ maxBatch: 100 })
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('执行拆批（D-03）', () => {
  it('未执行完的已确认建议会让任务保持 ready，下一批继续', async () => {
    const root = await makeTempDir('folio-split-root-')
    try {
      await touch(root, '实验一.txt', '实验')
      await touch(root, '实验二.txt', '实验')
      await touch(root, '实验三.txt', '实验')
      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
      await scanAndWait(service, task.id)
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])

      const first = await service.execute(task.id, { limit: 2 })
      assert.equal(first.counts.success, 2)
      assert.equal(service.getTask(task.id).status, 'ready', '还有剩余项时应保持 ready')

      const second = await service.execute(task.id, { limit: 2 })
      assert.equal(second.counts.success, 1)
      assert.equal(service.getTask(task.id).status, 'completed')
      assert.equal(service.getTask(task.id).stats.executed, 3)
      assert.equal(service.listExecutions(task.id).items.length, 2)
    } finally {
      await cleanup(root)
    }
  })
})
