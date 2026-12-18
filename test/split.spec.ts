/** 执行流程：已确认文件一次全部执行，不再按单批上限拆批。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { realpath, utimes, stat, unlink, writeFile } from 'node:fs/promises'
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
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('执行流程', () => {
  it('FR-07：恢复排除项保留原分类和名称，重新确认并检查冲突', async () => {
    const root = join(workDir, '恢复测试')
    const dir = join(root, '学术科研', '实验报告')
    await touch(root, '测试.txt', '正文')
    const task = await service.createTask({rangeRoots: [root]})
    await scanAndWait(service, task.id)
    const current = () => service.listProposals(task.id).items[0]!
    const proposalIds = [current().id]
    service.patchProposals(task.id, [
      {op:'setTarget', targetPath:dir, proposalIds},
      {op:'renameFile', fileStem:'实验三', proposalIds},
      {op:'confirm', proposalIds},
    ])
    const original = current()
    assert.equal(original.status, 'confirmed')
    service.patchProposals(task.id, [{op:'exclude', proposalIds}])
    assert.equal(current().status, 'excluded')
    assert.equal(service.patchProposals(task.id, [{op:'unconfirm', proposalIds}]).applied, 0)
    await touch(dir, '实验三.txt', '已占用')
    const before = await snapshotTree(root)
    assert.equal(service.patchProposals(task.id, [{op:'restore', proposalIds}]).applied, 1)
    assert.equal(current().targetPath, original.targetPath)
    assert.equal(current().topic, original.topic)
    assert.equal(current().status, 'pending')
    await service.detectConflicts(task.id)
    assert.equal(current().status, 'conflict')
    assert.equal(service.patchProposals(task.id, [{op:'restore', proposalIds}]).applied, 0)
    assert.deepEqual(await snapshotTree(root), before)
  })

  it('FR-09：同一分类八份先移动五份，再返回确认余下三份', async () => {
    const root = join(workDir, '分批')
    for (let i = 0; i < 8; i++) await touch(root, i + '.txt', '正文')
    const task = await service.createTask({rangeRoots:[root]})
    await scanAndWait(service, task.id)
    const items = service.listProposals(task.id).items
    const dir = join(root, '学习')
    service.patchProposals(task.id, [{op:'setTarget', targetPath:dir, proposalIds:items.map(p => p.id)}])
    for (const batch of [items.slice(0,5), items.slice(5)]) {
      service.patchProposals(task.id, [{op:'confirm', proposalIds:batch.map(p => p.id)}])
      const result = await service.execute(task.id, {scope:'categories', sourceRoots:[root],
        selection:batch.map(p => ({proposalId:p.id, targetPath:join(dir,p.fileName)}))})
      assert.equal(result.counts.success, batch.length)
      assert.equal(service.getTask(task.id).status, batch.length === 5 ? 'ready' : 'completed')
    }
  })

  it('FR-09：按来源和目标分类执行，同类待确认不阻断，其他分类冲突和排除项不阻断', async () => {
    const a = join(workDir, 'A')
    const b = join(workDir, 'B')
    for (const name of ['a.txt', 'b.txt', 'keep.txt', 'other.txt']) await touch(a, name, name)
    await touch(b, 'outside.txt', '乙')
    const task = await service.createTask({ rangeRoots: [a, b] })
    await scanAndWait(service, task.id)
    const items = service.listProposals(task.id).items
    const id = (name: string) => items.find(p => p.fileName === name)!.id
    const targetPath = join(a, '完成')
    service.patchProposals(task.id, [
      { op: 'setTarget', targetPath, proposalIds: ['a.txt', 'b.txt', 'keep.txt'].map(id) },
      { op: 'setTarget', targetPath: join(a, '其他'), proposalIds: [id('other.txt')] },
      { op: 'exclude', proposalIds: [id('keep.txt')] },
      { op: 'confirm', proposalIds: [id('a.txt')] },
    ])
    await touch(join(a, '其他'), 'other.txt', '占用')
    await service.detectConflicts(task.id)
    const selected = (name: string) => ({ proposalId: id(name), targetPath: join(targetPath, name) })
    const options = { scope: 'categories' as const, sourceRoots: [a], selection: [selected('a.txt')] }
    await assert.rejects(service.execute(task.id, { ...options, selection:[selected('b.txt')] }), { code: 'E_TASK_STATE_INVALID' })
    await assert.rejects(service.execute(task.id, { ...options, sourceRoots: [b] }))
    await assert.rejects(service.execute(task.id, { ...options, selection: [{ ...selected('a.txt'), targetPath: join(a, '错.txt') }] }))
    const result = await service.execute(task.id, options)
    assert.equal(result.counts.success, 1)
    assert.equal(service.getTask(task.id).status, 'ready')
    assert.ok((await stat(join(a, 'b.txt'))).isFile())
    for (const file of [join(a, 'keep.txt'), join(a, 'other.txt'), join(b, 'outside.txt'), ...options.selection.map(s => s.targetPath)]) {
      assert.ok((await stat(file)).isFile())
    }
  })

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
    const selected = service.listProposals(task.id).items
    const entries = selected.map(p => ({ proposalId:p.id, targetPath:p.targetPath }))
    await assert.rejects(service.execute(task.id, { scope:'sources', sourceRoots:[a],
      selection:entries.filter(p => p.proposalId === ids[1]) }), { code:'E_INVALID_ARGUMENT' })
    await assert.rejects(execute(workDir), { code: 'E_INVALID_ARGUMENT' })
    await assert.rejects(execute(a, b), { code: 'E_TASK_STATE_INVALID' })
    assert.equal(service.listExecutions(task.id).items.length, 0)
    const before = await snapshotTree(b)
    const first = await service.execute(task.id, { scope:'sources', sourceRoots:[a],
      selection:entries.filter(p => p.proposalId === ids[0]) })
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

  async function withTwoFiles(run: (taskId: string, paths: string[], ids: string[], destination: string) => Promise<void>) {
    const root = await realpath(await makeTempDir('folio-execution-flow-'))
    try {
      const paths = await Promise.all(['a.txt', 'b.txt'].map((name) => touch(root, name, '实验内容')))
      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
      await scanAndWait(service, task.id)
      const ids = service.listProposals(task.id).items.sort((a, b) => a.fromPath.localeCompare(b.fromPath)).map(({ id }) => id)
      const dest = join(root, '整理后')
      service.patchProposals(task.id, [{ op: 'setTarget', proposalIds: ids, targetPath: dest }])
      await run(task.id, paths, ids, dest)
    } finally {
      await cleanup(root)
    }
  }

  it('执行只移动确认清单中的文件，页面可继续处理其他建议', async () => {
    await withTwoFiles(async (taskId, paths, ids, dest) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: ids }])
      const report = await service.execute(taskId, { selection: [{ proposalId: ids[1]!, targetPath: join(dest, 'b.txt') }] })
      assert.deepEqual(report.items.map(({ proposalId }) => proposalId), [ids[1]])
      assert.ok(await stat(paths[0]!))
      assert.equal(service.getTask(taskId).status, 'ready')
      await assert.rejects(service.execute(taskId, { selection: [{ proposalId: ids[0]!, targetPath: join(dest, 'old-target.txt') }] }),
        { code: 'E_TASK_STATE_INVALID' })
      service.patchProposals(taskId, [{ op: 'setTarget', proposalIds: [ids[0]!], targetPath: join(dest, '新位置') }])
      assert.equal(service.listProposals(taskId).items.find(({ id }) => id === ids[0])?.status, 'pending')
      assert.equal(service.listProposals(taskId, { executionReady: true }).items.length, 0)
    })
  })

  it('只有部分建议执行后，仍能确认余下的建议', async () => {
    await withTwoFiles(async (taskId, _paths, ids) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[0]!] }])
      assert.equal((await service.execute(taskId)).counts.success, 1)
      assert.equal(service.patchProposals(taskId, [{ op: 'unconfirm', proposalIds: [ids[0]!] }]).rejected.length, 1)
      assert.equal(service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[1]!] }]).applied, 1)
      assert.equal(service.patchProposals(taskId, [{ op: 'exclude', proposalIds: [ids[1]!] }]).applied, 1)
      assert.equal(service.getTask(taskId).status, 'completed')
    })
  })

  it('源文件缺失时保留失败记录，其余已确认文件仍在同一次执行中移动', async () => {
    await withTwoFiles(async (taskId, paths, ids, dest) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: ids }])
      await unlink(paths[0]!)
      const first = await service.execute(taskId)
      assert.equal(first.counts.failed, 1)
      assert.equal(first.counts.success, 1)
      assert.equal(service.getExecution(taskId, first.executionId).counts.failed, 1)
      assert.equal(first.items.find((item) => item.proposalId === ids[1])?.result, 'success')
      assert.ok(await stat(join(dest, 'b.txt')))
      assert.equal(service.getTask(taskId).status, 'partially_failed')
    })
  })

  it('旧版任务缺少扫描哈希时要求重新扫描', async () => {
    await withTwoFiles(async (taskId, paths, ids) => {
      assert.ok(service.listProposals(taskId).items.every(item => !item.requiresRescan))
      db.prepare('UPDATE files SET content_hash = NULL WHERE task_id = ?').run(taskId)
      assert.ok(service.listProposals(taskId).items.every(item => item.requiresRescan))
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[0]!] }])
      const result = await service.execute(taskId)
      assert.equal(result.items[0]?.errorCode, 'E_SOURCE_CHANGED')
      await stat(paths[0]!)
    })
  })

  it('同大小同修改时间的替换文件不能沿用已确认建议（FR-05）', async () => {
    await withTwoFiles(async (taskId, paths, ids, dest) => {
      const file = paths[0]!
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[0]!] }])
      const before = await stat(file)
      await writeFile(file, '替换内容')
      await utimes(file, before.atime, Math.round(before.mtimeMs) / 1000)
      const after = await stat(file)
      assert.equal(after.size, before.size)
      assert.equal(Math.round(after.mtimeMs), Math.round(before.mtimeMs))
      const result = await service.execute(taskId)
      assert.equal(result.items[0]?.errorCode, 'E_SOURCE_CHANGED')
      await stat(file)
      await assert.rejects(stat(join(dest, 'a.txt')), { code: 'ENOENT' })
    })
  })

  it('源文件的扫描状态变化后不会按原建议移动', async () => {
    await withTwoFiles(async (taskId, paths, ids, dest) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[0]!] }])
      await writeFile(paths[0]!, '确认后修改了文件内容和大小')
      const result = await service.execute(taskId)
      assert.equal(result.counts.success, 0)
      assert.equal(result.items[0]?.errorCode, 'E_SOURCE_CHANGED')
      await assert.rejects(stat(join(dest, 'a.txt')), { code: 'ENOENT' })
    })
  })

  it('手动只确认一部分时只执行已确认项，后续确认可独立执行与撤销', async () => {
    await withTwoFiles(async (taskId, _paths, ids, dest) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[0]!] }])
      const first = await service.execute(taskId)
      assert.equal(first.counts.success, 1)
      assert.equal((await service.revert(taskId, { executionId: first.executionId })).result, 'completed')
      assert.equal(service.getTask(taskId).status, 'ready')
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [ids[1]!] }])
      const second = await service.execute(taskId)
      assert.equal(second.items[0]?.proposalId, ids[1])
      assert.ok(await stat(join(dest, 'b.txt')))
      assert.equal(service.getTask(taskId).status, 'completed')
      assert.equal((await service.revert(taskId, { executionId: second.executionId })).result, 'completed')
      assert.equal(service.getTask(taskId).status, 'reverted')
    })
  })

  it('全部已确认文件一次执行完成，不读取旧版 maxBatch，也不拆批', async () => {
    const root = await makeTempDir('folio-no-batch-')
    try {
      for (let index = 0; index < 5; index += 1) await touch(root, `实验材料${index}.txt`, '实验步骤：称量。实验结果：测得 3.2 kg。')
      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
      await scanAndWait(service, task.id)
      db.prepare(
        "INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(JSON.stringify({ maxBatch: 1 }))
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((p) => p.id) }])

      const report = await service.execute(task.id)
      assert.equal(report.counts.success, 5)
      assert.equal(report.counts.failed, 0)
      assert.equal(service.listExecutions(task.id).items.length, 1)
      assert.equal(service.getTask(task.id).status, 'completed')
      assert.equal(service.getTask(task.id).stats.executed, 5)
    } finally {
      await cleanup(root)
    }
  })
})
