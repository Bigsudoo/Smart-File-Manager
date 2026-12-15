import assert from 'node:assert/strict'
import { it } from 'node:test'
import { existsSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase } from '../src/domain/db.ts'
import { resolveProposalOpenPath } from '../src/domain/open-proposal.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

it('FR-08：自动避让后仍可核对原目标，拒绝错误关联及已变化的目标', async () => {
  const root = await makeTempDir('folio-compare-')
  const db = openDatabase(':memory:')
  const policy = fakePolicy()
  const service = new TaskService(db, policy)
  try {
    service.patchSettings({ conflictPolicy: 'rename' })
    await touch(root, '报告.txt', '实验报告')
    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    const proposal = service.listProposals(task.id).items[0]!
    const file = await touch(root, join('目标', '报告.txt'), '之前的报告')
    service.patchProposals(task.id, [{ op: 'setTarget', proposalIds: [proposal.id], targetPath: join(root, '目标') }])
    await service.detectConflicts(task.id)
    const row = service.listConflicts(task.id).items[0]!
    assert.equal(row.originalTargetPath, file)
    assert.notEqual(row.targetPath, file)
    const resolve = (id: string) => resolveProposalOpenPath(db, task, proposal.id, policy, id)
    assert.equal(await resolve(row.id), file)
    assert.equal((await service.previewProposalFile(task.id, proposal.id)).content, '实验报告')
    assert.equal((await service.previewProposalFile(task.id, proposal.id, row.id)).content, '之前的报告')
    await assert.rejects(service.previewProposalFile(task.id, proposal.id, 'missing'), { code: 'E_INVALID_ARGUMENT' })
    await assert.rejects(resolve('missing'), { code: 'E_INVALID_ARGUMENT' })
    await touch(root, join('目标', '报告.txt'), '文件已经被修改过')
    await assert.rejects(resolve(row.id), { code: 'E_INVALID_ARGUMENT' })
  } finally {
    db.close()
    await cleanup(root)
  }
})

it('BR-01/02：批量采纳仅更新建议，同名须处理，单独修改后确认执行并撤销', async () => {
  const root = await makeTempDir('folio-batch-rename-')
  const db = openDatabase(':memory:')
  const service = new TaskService(db, fakePolicy())
  try {
    service.patchSettings({ suggestNamesFromContent: true })
    await touch(root, '001.txt', '学院会议纪要 预算')
    await touch(root, '002.txt', '学院会议纪要 招生')
    const before = await snapshotTree(root)
    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    const ids = service.listProposals(task.id).items.map((p) => p.id)
    assert.equal(ids.length, 2)
    const targetPath = join(root, '会议')
    service.patchProposals(task.id, [{ op: 'setTarget', proposalIds: ids, targetPath }])
    const edit = service.patchProposals(task.id, ids.map((id) => ({
      op: 'renameFile', proposalIds: [id], fileStem: '学院会议纪要',
    })))
    assert.equal(edit.applied, 2)
    assert.equal(edit.counts.confirmed, 0)
    assert.equal((await service.detectConflicts(task.id)).unresolved, 1)
    await assert.rejects(service.execute(task.id), { code: 'E_NAME_CONFLICT' })
    const conflict = service.listConflicts(task.id).items[0]!
    service.patchProposals(task.id, [{ op: 'renameFile', proposalIds: [conflict.proposalId], fileStem: '学院会议纪要补充' }])
    assert.equal((await service.detectConflicts(task.id)).unresolved, 0)
    await assert.rejects(service.execute(task.id), { code: 'E_INVALID_ARGUMENT' })
    assert.deepEqual(await snapshotTree(root), before)
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: ids }])
    const report = await service.execute(task.id)
    assert.equal(report.counts.success, 2)
    for (const stem of ['学院会议纪要', '学院会议纪要补充']) assert.ok(existsSync(join(targetPath, stem + '.txt')))
    assert.equal((await service.revert(task.id, { executionId: report.executionId })).result, 'completed')
    for (const name of ['001.txt', '002.txt']) assert.ok(existsSync(join(root, name)))
  } finally {
    db.close()
    await cleanup(root)
  }
})

it('打开分类建议时使用实际文件位置，并拒绝不属于任务的建议', async () => {
  const root = await makeTempDir('folio-open-proposal-')
  const db = openDatabase(':memory:')
  const policy = fakePolicy()
  const service = new TaskService(db, policy)
  try {
    await touch(root, '实验报告.txt', '记录实验结果')
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.ok(proposal)
    assert.equal(await resolveProposalOpenPath(db, task, proposal.id, policy), proposal.fromPath)
    await assert.rejects(resolveProposalOpenPath(db, task, '另一条建议', policy), { code: 'E_INVALID_ARGUMENT' })

    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [proposal.id] }])
    const report = await service.execute(task.id)
    assert.equal(report.counts.success, 1)
    assert.equal(await resolveProposalOpenPath(db, task, proposal.id, policy), proposal.targetPath)
    await service.revert(task.id, { executionId: report.executionId })
    assert.equal(await resolveProposalOpenPath(db, task, proposal.id, policy), proposal.fromPath)
  } finally {
    db.close()
    await cleanup(root)
  }
})

it('打开前拒绝经过目录联接跳出授权范围的建议路径', async () => {
  const root = await makeTempDir('folio-open-scope-')
  const outside = await makeTempDir('folio-open-outside-')
  const db = openDatabase(':memory:')
  const policy = fakePolicy()
  const service = new TaskService(db, policy)
  try {
    await touch(root, '实验报告.txt', '记录实验结果')
    await touch(outside, '实验报告.txt', '范围外文件')
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.ok(proposal)
    const link = join(root, '联接')
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    db.prepare('UPDATE files SET abs_path = ? WHERE id = ?').run(join(link, proposal.fileName), proposal.fileId)
    await assert.rejects(resolveProposalOpenPath(db, task, proposal.id, policy), { code: 'E_PATH_OUT_OF_SCOPE' })
  } finally {
    db.close()
    await cleanup(root)
    await cleanup(outside)
  }
})

it('手动改名先保存建议，保留扩展名并要求重新确认，执行与撤销沿用移动事务', async () => {
  const root = await makeTempDir('folio-manual-rename-')
  const db = openDatabase(':memory:')
  const service = new TaskService(db, fakePolicy())
  try {
    await touch(root, '1.txt', '记录实验结果')
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.ok(proposal)
    const proposalIds = [proposal.id]
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds }])
    assert.equal(service.patchProposals(task.id, [{ op: 'renameFile', proposalIds, fileStem: '../其他' }]).rejected[0]?.code, 'E_INVALID_ARGUMENT')
    assert.equal(service.patchProposals(task.id, [{ op: 'renameFile', proposalIds, fileStem: '实验结果' }]).applied, 1)
    const renamed = service.listProposals(task.id).items[0]!
    assert.equal(renamed.status, 'pending')
    assert.equal(existsSync(renamed.fromPath), true)
    assert.equal(existsSync(renamed.targetPath), false)

    const directory = join(root, '资料')
    service.patchProposals(task.id, [{ op: 'setTarget', proposalIds, targetPath: directory }])
    const expected = join(directory, '实验结果.txt')
    assert.equal(service.listProposals(task.id).items[0]?.targetPath, expected)
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds }])
    const report = await service.execute(task.id)
    assert.equal(report.counts.success, 1)
    assert.equal(existsSync(expected), true)
    assert.equal((await service.revert(task.id, { executionId: report.executionId })).result, 'completed')
    assert.equal(existsSync(renamed.fromPath), true)
  } finally {
    db.close()
    await cleanup(root)
  }
})
