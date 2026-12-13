/** D-03 拆批：超过单批上限时任务保持 ready，可继续下一批。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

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
  it('FR-07：跨目录批量改目标不写文件，重新确认后两处来源均移入所选目录', async () => {
    const roots = [join(workDir, 'A'), join(workDir, 'B')]
    await touch(roots[0]!, '甲.txt', '甲')
    await touch(roots[1]!, '乙.txt', '乙')
    const task = await service.createTask({ rangeRoots: roots })
    await scanAndWait(service, task.id)
    const proposalIds = service.listProposals(task.id).items.map((item) => item.id)
    assert.equal(proposalIds.length, 2)
    const before = await Promise.all(roots.map((root) => snapshotTree(root)))
    const targetPath = join(roots[1]!, '自定归档')
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds }])
    const edit = service.patchProposals(task.id, [{ op: 'setTarget', proposalIds, targetPath }])
    assert.equal(edit.applied, 2)
    assert.equal(edit.counts.pending, 2)
    assert.deepEqual(await Promise.all(roots.map((root) => snapshotTree(root))), before)
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds }])
    const report = await service.execute(task.id)
    assert.equal(report.counts.success, 2)
    assert.deepEqual(report.items.map((item) => item.toPath).sort(),
      ['甲.txt', '乙.txt'].map((name) => join(targetPath, name)).sort())
  })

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
