import assert from 'node:assert/strict'
import { it } from 'node:test'
import { existsSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase } from '../src/domain/db.ts'
import { resolveProposalOpenPath } from '../src/domain/open-proposal.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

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
