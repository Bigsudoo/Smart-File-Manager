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
  it('FR-09：多个确认完毕的来源可一起执行，排除项留在原处', async () => {
    const roots = [join(workDir, 'A'), join(workDir, 'B')]
    await touch(roots[0]!, 'a.txt', '甲')
    await touch(roots[0]!, 'keep.txt', '保留')
    await touch(roots[1]!, 'b.txt', '乙')
    const task = await service.createTask({ rangeRoots: roots })
    await scanAndWait(service, task.id)
    const items = service.listProposals(task.id).items
    service.patchProposals(task.id, [
      { op: 'exclude', proposalIds: items.filter((p) => p.fileName === 'keep.txt').map((p) => p.id) },
      { op: 'confirm', proposalIds: items.filter((p) => p.fileName !== 'keep.txt').map((p) => p.id) },
    ])
    const result = await service.execute(task.id, { scope: 'sources', sourceRoots: roots })
    assert.deepEqual(result.items.map((item) => item.fromPath).sort(), [join(roots[0]!, 'a.txt'), join(roots[1]!, 'b.txt')])
    assert.equal(result.counts.success, 2)
    assert.equal(service.getTask(task.id).status, 'completed')
  })

  it('FR-09：按来源分次执行，共用目标也不带走尚未确认完的目录', async () => {
    const a = join(workDir, 'A')
    const b = join(workDir, 'AB')
    await touch(a, 'a.txt', '甲')
    await touch(b, 'b.txt', '乙')
    await touch(b, 'c.txt', '丙')
    const task = await service.createTask({ rangeRoots: [a, b] })
    await scanAndWait(service, task.id)
    const ids = service.listProposals(task.id).items.sort((x, y) => x.fileName.localeCompare(y.fileName)).map((item) => item.id)
    const targetPath = join(a, '归档')
    service.patchProposals(task.id, [
      { op: 'setTarget', proposalIds: ids, targetPath },
      { op: 'confirm', proposalIds: ids.slice(0, 2) },
    ])
    const execute = (...sourceRoots: string[]) => service.execute(task.id, { scope: 'sources', sourceRoots })
    await assert.rejects(execute(workDir), { code: 'E_INVALID_ARGUMENT' })
    await assert.rejects(execute(a, b), { code: 'E_TASK_STATE_INVALID' })
    assert.equal(service.listExecutions(task.id).items.length, 0)
    const before = await snapshotTree(b)
    const first = await execute(a)
    assert.equal(first.counts.success, 1)
    assert.deepEqual(await snapshotTree(b), before)
    assert.equal(service.getTask(task.id).status, 'ready')
    assert.deepEqual(service.listProposals(task.id).items.filter((p) => p.attempted).map((p) => p.id), [ids[0]])
    const locked = service.patchProposals(task.id, [{ op: 'unconfirm', proposalIds: ids.slice(0, 1) }])
    assert.equal(locked.rejected[0]?.code, 'E_TASK_STATE_INVALID')
    await assert.rejects(execute(a), { code: 'E_INVALID_ARGUMENT' })
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: ids.slice(2) }])
    const last = await execute(b)
    assert.equal(last.counts.success, 2)
    assert.equal(service.getTask(task.id).status, 'completed')
    assert.equal(service.listExecutions(task.id).items.length, 2)
  })

  it('FR-09：其他来源的冲突不阻塞已确认目录，跳过最后的冲突后完成任务', async () => {
    const a = join(workDir, 'A')
    const b = join(workDir, 'B')
    await touch(a, '甲.txt', '甲')
    await touch(b, '乙.txt', '乙')
    const task = await service.createTask({ rangeRoots: [a, b] })
    await scanAndWait(service, task.id)
    const files = service.listProposals(task.id).items
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: files.map((p) => p.id) }])
    await touch(b, '归档/乙.txt', '已有文件')
    service.patchProposals(task.id, [{ op: 'setTarget', proposalIds: [files[1]!.id], targetPath: join(b, '归档') }])
    await service.detectConflicts(task.id)
    await assert.rejects(service.execute(task.id, { scope: 'sources', sourceRoots: [b] }), { code: 'E_NAME_CONFLICT' })
    const report = await service.execute(task.id, { scope: 'sources', sourceRoots: [a] })
    assert.equal(report.counts.success, 1)
    assert.equal(service.getTask(task.id).status, 'ready')
    await service.resolveConflict(task.id, service.listConflicts(task.id).items[0]!.id, { strategy: 'skipFile' })
    assert.equal(service.getTask(task.id).status, 'completed')
  })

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
