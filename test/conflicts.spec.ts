/**
 * 同名冲突清单（FR-08、BR-02、DC-06）。
 *
 * 覆盖：
 * - 目标位置已存在同名文件 → 冲突进入清单、建议标 conflict、不能直接确认；
 * - 同一 targetPath 被两条建议抢占（DC-06）→ 排序靠后的标冲突；
 * - skipFile / keepBoth 只改建议层，物理层零变更（BR-01）；
 * - replace 返回 E_FEATURE_DISABLED（BR-03 不允许覆盖既有文件）；
 * - 冲突目标消失后按文件系统事实消解（DC-07）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { rm } from 'node:fs/promises'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { createDispatcher } from '../src/main/dispatch.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

let workDir: string
let scanRoot: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-conflict-work-')
  scanRoot = await makeTempDir('folio-conflict-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())

  await touch(scanRoot, '实验三-实验报告.pdf', 'incoming')
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(scanRoot)
})

async function scannedTask(): Promise<string> {
  const task = await service.createTask({ rangeRoots: [scanRoot] })
  const job = await scanAndWait(service, task.id)
  assert.equal(job.status, 'completed')
  return task.id
}

/** 取 实验三-实验报告.pdf 对应的建议与冲突。 */
function findProposal(taskId: string): { id: string; targetPath: string } {
  const proposal = service.listProposals(taskId).items.find((item) => item.fileName === '实验三-实验报告.pdf')
  assert.ok(proposal, '扫描结果里应包含 实验三-实验报告.pdf')
  return { id: proposal.id, targetPath: proposal.targetPath }
}

/** 在建议的目标位置放一个已有文件，制造 BR-02 冲突，并完成检测。 */
async function makeExistingTarget(taskId: string): Promise<{ proposalId: string; conflictId: string }> {
  const proposal = findProposal(taskId)
  await touch(join(scanRoot, '未归类'), '实验三-实验报告.pdf', 'existing-content')
  await service.detectConflicts(taskId)
  const conflict = service
    .listConflicts(taskId)
    .items.find((item) => item.proposalId === proposal.id && item.resolved === false)
  assert.ok(conflict, '应检测出既有同名文件冲突')
  return { proposalId: proposal.id, conflictId: conflict.id }
}

describe('DC-06：批次内抢占同一 targetPath', () => {
  for (const moveIncoming of [true, false]) {
    it('FR-08：原占位文件留在原地，冲突文件' + (moveIncoming ? '等待移动' : '也留在原地'), async () => {
      await touch(scanRoot, 'a/同名.pdf', 'first')
      await touch(scanRoot, 'b/同名.pdf', 'second')
      const taskId = await scannedTask()
      const conflict = service.listConflicts(taskId).items[0]!
      const items = service.listProposals(taskId).items
      const peer = items.find(p => p.targetPath === conflict.targetPath && p.id !== conflict.proposalId)!
      const other = items.find(p => p.targetPath !== conflict.targetPath)!
      await assert.rejects(service.resolveConflict(taskId, conflict.id, {strategy:'skipFile', stayPeerId:other.id, moveIncoming}))
      const before = await snapshotTree(scanRoot)
      await service.resolveConflict(taskId, conflict.id, {strategy:'skipFile', stayPeerId:peer.id, moveIncoming})
      await service.detectConflicts(taskId)
      const status = (id:string) => service.listProposals(taskId).items.find(p => p.id === id)?.status
      assert.equal(status(peer.id), 'excluded')
      assert.equal(status(conflict.proposalId), moveIncoming ? 'pending' : 'excluded')
      assert.deepEqual(await snapshotTree(scanRoot), before)
    })
  }

  it('扫描后自动把后一条建议标为冲突，另一条保持 pending', async () => {
    await touch(scanRoot, 'a/同名.pdf', 'first')
    await touch(scanRoot, 'b/同名.pdf', 'second')

    const taskId = await scannedTask()
    const page = service.listConflicts(taskId)
    assert.equal(page.items.length, 1)
    assert.equal(page.nextCursor, null)

    const conflict = page.items[0]!
    assert.equal(conflict.existing, null, '批次内抢占没有既有文件')
    assert.equal(conflict.resolved, false)
    assert.equal(conflict.strategy, null)
    assert.equal(conflict.fileName, '同名.pdf')

    const proposals = service.listProposals(taskId).items
    const conflicted = proposals.find((item) => item.id === conflict.proposalId)
    assert.equal(conflicted?.status, 'conflict')
    assert.equal(service.listProposals(taskId).counts.conflict, 1)

    const others = proposals.filter((item) => item.fileName.endsWith('同名.pdf') && item.id !== conflict.proposalId)
    assert.equal(others.length, 1)
    assert.equal(others[0]?.status, 'pending')
  })

  for (const strategy of ['skipFile', 'keepBoth'] as const) {
    it(`批次内同名冲突按 ${strategy} 处理后，刷新仍可执行（BR-02、DC-06）`, async () => {
      await touch(scanRoot, 'a/同名.pdf', 'first')
      await touch(scanRoot, 'b/同名.pdf', 'second')

      const taskId = await scannedTask()
      const [conflict] = service.listConflicts(taskId).items
      assert.ok(conflict)
      assert.equal(conflict.existing, null)
      const before = await snapshotTree(scanRoot)
      const other = service.listProposals(taskId).items.find((item) =>
        item.targetPath === conflict.targetPath && item.id !== conflict.proposalId)
      assert.ok(other)
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [other.id] }])

      const resolved = await service.resolveConflict(taskId, conflict.id, { strategy })
      assert.equal(resolved.strategy, strategy)
      assert.deepEqual(await service.detectConflicts(taskId), { created: 0, unresolved: 0 })
      const proposal = service.listProposals(taskId).items.find((item) => item.id === conflict.proposalId)
      assert.equal(proposal?.status, strategy === 'skipFile' ? 'excluded' : 'pending')
      assert.equal(proposal?.targetPath, resolved.targetPath)
      if (strategy === 'keepBoth') {
        assert.notEqual(resolved.targetPath, conflict.targetPath)
        service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [conflict.proposalId] }])
      }
      assert.deepEqual(await snapshotTree(scanRoot), before)
      const result = await service.execute(taskId)
      assert.equal(result.counts.success, strategy === 'skipFile' ? 1 : 2)
    })
  }
})

describe('BR-02：目标位置已有同名文件', () => {
  it('批量启用自动改名处理已有任务，以序号避让现有文件和批内目标', async () => {
    const first = await scannedTask()
    const second = await scannedTask()
    await makeExistingTarget(first)
    await touch(join(scanRoot, '未归类'), '实验三-实验报告_1.pdf', 'reserved-on-disk')
    assert.equal((await service.detectConflicts(second)).unresolved, 1)
    const before = await snapshotTree(scanRoot)
    assert.equal(service.getSettings().conflictPolicy, 'skip')

    const invoke = createDispatcher(service)
    assert.deepEqual(await invoke('POST /v1/settings/conflicts/auto-rename'), {
      status: 200, body: { tasks: 2, renamed: 2, remaining: 0 },
    })
    assert.equal(service.getSettings().conflictPolicy, 'rename')
    assert.equal(service.getSettings().renameTemplate, '{name}_{n}{ext}')
    for (const id of [first, second]) {
      const proposal = service.listProposals(id).items.find(({ fromPath }) => fromPath === join(scanRoot, '实验三-实验报告.pdf'))
      assert.equal(proposal?.status, 'pending')
      assert.equal(proposal?.targetPath, join(scanRoot, '未归类', '实验三-实验报告_2.pdf'))
    }
    assert.deepEqual(await invoke('POST /v1/settings/conflicts/auto-rename'), {
      status: 200, body: { tasks: 0, renamed: 0, remaining: 0 },
    })
    assert.deepEqual(await snapshotTree(scanRoot), before)
  })

  it('手动改目标后重新检测新目录的同名冲突', async () => {
    const taskId = await scannedTask()
    const { proposalId, conflictId } = await makeExistingTarget(taskId)
    const newDir = join(scanRoot, '其他分类')
    await touch(newDir, '实验三-实验报告.pdf', 'another existing file')
    const before = await snapshotTree(scanRoot)

    const result = service.patchProposals(taskId, [{ op: 'setTarget', proposalIds: [proposalId], targetPath: newDir }])
    assert.equal(result.applied, 1)
    await service.detectConflicts(taskId)
    const [conflict] = service.listConflicts(taskId).items
    assert.ok(conflict)
    assert.notEqual(conflict.id, conflictId)
    assert.equal(conflict.targetPath, join(newDir, '实验三-实验报告.pdf'))
    assert.deepEqual(await snapshotTree(scanRoot), before)
  })

  it('检测出冲突并记录既有文件信息，且不写物理层（BR-01）', async () => {
    const taskId = await scannedTask()
    await touch(join(scanRoot, '未归类'), '实验三-实验报告.pdf', 'existing-content')
    const before = await snapshotTree(scanRoot)

    const detected = await service.detectConflicts(taskId)
    assert.equal(detected.created, 1)

    const afterDetect = await snapshotTree(scanRoot)
    assert.deepEqual(afterDetect, before, '检测冲突只写数据库')

    const proposal = findProposal(taskId)
    const conflict = service.listConflicts(taskId).items.find((item) => item.proposalId === proposal.id)!
    assert.ok(conflict)
    assert.equal(conflict.existing?.size, 'existing-content'.length)
    assert.equal(conflict.incoming.size, 'incoming'.length)
    assert.equal(conflict.resolved, false)

    const row = service.listProposals(taskId).items.find((item) => item.id === proposal.id)!
    assert.equal(row.status, 'conflict')
    assert.equal(row.conflictId, conflict.id)
  })

  it('重复检测不会重复创建冲突（幂等）', async () => {
    const taskId = await scannedTask()
    await touch(join(scanRoot, '未归类'), '实验三-实验报告.pdf', 'existing-content')
    const first = await service.detectConflicts(taskId)
    const second = await service.detectConflicts(taskId)
    assert.equal(first.created, 1)
    assert.equal(second.created, 0)
    assert.equal(second.unresolved, 1)
  })

  it('冲突中的建议不能直接确认（BR-02）', async () => {
    const taskId = await scannedTask()
    const { proposalId } = await makeExistingTarget(taskId)

    const patch = service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [proposalId] }])
    assert.equal(patch.applied, 0)
    assert.equal(patch.rejected[0]?.code, 'E_NAME_CONFLICT')
  })
})

describe('冲突处理策略', () => {
  it('skipFile：建议标记 excluded，冲突已解决', async () => {
    const taskId = await scannedTask()
    const { proposalId, conflictId } = await makeExistingTarget(taskId)

    const resolved = await service.resolveConflict(taskId, conflictId, { strategy: 'skipFile' })
    assert.equal(resolved.resolved, true)
    assert.equal(resolved.strategy, 'skipFile')

    const proposal = service.listProposals(taskId).items.find((item) => item.id === proposalId)
    assert.equal(proposal?.status, 'excluded')
    assert.equal(proposal?.conflictId, null)
    assert.equal(service.listProposals(taskId).counts.conflict, 0)
    assert.equal(service.listProposals(taskId).counts.excluded, 1)
  })

  it('keepBoth：按 BR-21 生成“原名 (n).扩展名”，建议回到 pending，物理层不变（BR-01）', async () => {
    const taskId = await scannedTask()
    const { proposalId, conflictId } = await makeExistingTarget(taskId)
    const before = await snapshotTree(scanRoot)

    const resolved = await service.resolveConflict(taskId, conflictId, { strategy: 'keepBoth' })
    assert.equal(resolved.resolved, true)
    assert.equal(resolved.strategy, 'keepBoth')
    assert.ok(resolved.targetPath.endsWith('实验三-实验报告 (1).pdf'), resolved.targetPath)

    const proposal = service.listProposals(taskId).items.find((item) => item.id === proposalId)!
    assert.equal(proposal.status, 'pending')
    assert.equal(proposal.targetPath, resolved.targetPath)
    assert.equal(proposal.conflictId, null)
    assert.deepEqual(await snapshotTree(scanRoot), before, '处理冲突只写数据库')
  })

  it('replace：违反 BR-03，返回 E_FEATURE_DISABLED', async () => {
    const taskId = await scannedTask()
    const { conflictId } = await makeExistingTarget(taskId)

    await assert.rejects(
      service.resolveConflict(taskId, conflictId, { strategy: 'replace', confirmReplace: true }),
      { code: 'E_FEATURE_DISABLED' },
    )
  })

  it('已处理的冲突不能重复处理', async () => {
    const taskId = await scannedTask()
    const { conflictId } = await makeExistingTarget(taskId)
    await service.resolveConflict(taskId, conflictId, { strategy: 'skipFile' })
    await assert.rejects(service.resolveConflict(taskId, conflictId, { strategy: 'skipFile' }), {
      code: 'E_TASK_STATE_INVALID',
    })
  })

  it('未知策略返回 E_INVALID_ARGUMENT', async () => {
    const taskId = await scannedTask()
    const { conflictId } = await makeExistingTarget(taskId)
    await assert.rejects(
      service.resolveConflict(taskId, conflictId, { strategy: 'nope' as never }),
      { code: 'E_INVALID_ARGUMENT' },
    )
  })
})

describe('DC-07：冲突目标消失', () => {
  it('目标文件被删除后，处理冲突按文件系统事实回退为 pending', async () => {
    const taskId = await scannedTask()
    const { proposalId, conflictId } = await makeExistingTarget(taskId)

    await rm(join(scanRoot, '未归类', '实验三-实验报告.pdf'))
    const resolved = await service.resolveConflict(taskId, conflictId, { strategy: 'skipFile' })
    assert.equal(resolved.resolved, true)
    assert.equal(resolved.strategy, null)

    const proposal = service.listProposals(taskId).items.find((item) => item.id === proposalId)
    assert.equal(proposal?.status, 'pending')
    assert.equal(service.listProposals(taskId).counts.conflict, 0)
  })
})

describe('资源不存在', () => {
  it('未知任务与未知冲突都返回 E_TASK_NOT_FOUND', async () => {
    const taskId = await scannedTask()
    await assert.rejects(service.resolveConflict(taskId, 'missing-conflict', { strategy: 'skipFile' }), {
      code: 'E_TASK_NOT_FOUND',
    })
    await assert.rejects(service.resolveConflict('missing-task', 'x', { strategy: 'skipFile' }), {
      code: 'E_TASK_NOT_FOUND',
    })
    assert.throws(() => service.listConflicts('missing-task'), { code: 'E_TASK_NOT_FOUND' })
  })
})

describe('BR-02：未决冲突阻断执行（错误码带数量）', () => {
  it('存在未决冲突时 execute 返回 E_NAME_CONFLICT；处理后正常执行', async () => {
    await touch(scanRoot, '作业一.pdf', 'homework')
    const taskId = await scannedTask()

    const homework = service.listProposals(taskId).items.find((item) => item.fileName === '作业一.pdf')
    assert.ok(homework, '扫描结果应包含 作业一.pdf')
    const patched = service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [homework.id] }])
    assert.equal(patched.applied, 1)

    const { conflictId } = await makeExistingTarget(taskId)

    await assert.rejects(service.execute(taskId), (error: unknown) => {
      const value = error as { code?: string; details?: { count?: number } }
      assert.equal(value.code, 'E_NAME_CONFLICT')
      assert.equal(value.details?.count, 1, 'details.count 应给出未决冲突数量')
      return true
    })

    // 处理完冲突（跳过冲突文件）后，已确认的建议可以正常执行。
    await service.resolveConflict(taskId, conflictId, { strategy: 'skipFile' })
    const report = await service.execute(taskId)
    assert.equal(report.counts.success, 1)
    assert.equal(report.counts.failed, 0)
  })

  it('未决冲突按任务统计，不影响其他任务', async () => {
    await touch(scanRoot, '作业二.pdf', 'homework')
    const withConflict = await scannedTask()
    await makeExistingTarget(withConflict)

    // 另一个任务没有任何冲突，应能正常执行（哪怕前一个任务还有未决冲突）。
    const cleanRoot = await makeTempDir('folio-conflict-clean-')
    try {
      await touch(cleanRoot, '笔记一.pdf', 'notes')
      const clean = await service.createTask({ rangeRoots: [cleanRoot] })
      await scanAndWait(service, clean.id)
      const proposal = service.listProposals(clean.id).items.find((item) => item.fileName === '笔记一.pdf')
      assert.ok(proposal, '扫描结果应包含 笔记一.pdf')
      service.patchProposals(clean.id, [{ op: 'confirm', proposalIds: [proposal.id] }])

      const report = await service.execute(clean.id)
      assert.equal(report.counts.success, 1, '其他任务的未决冲突不应阻断本任务')
    } finally {
      await cleanup(cleanRoot)
    }
  })
})

describe('执行后不再误判冲突（2026-11-18 实机问题）', () => {
  it('已成功移动的文件重新检测时不应变成冲突', async () => {
    const taskId = await scannedTask()
    const proposal = findProposal(taskId)
    service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [proposal.id] }])

    const report = await service.execute(taskId)
    assert.equal(report.counts.success, 1)
    assert.equal(report.counts.failed, 0)

    // 执行后目标位置已有同名文件（就是刚移入的那个），检测不能再把它当成冲突。
    const detected = await service.detectConflicts(taskId)
    assert.equal(detected.created, 0, '已移动的文件不应再创建冲突')
    assert.equal(detected.unresolved, 0)
    assert.equal(service.listConflicts(taskId).items.length, 0)
  })
})

describe('FR-08：三份及以上同名文件按组一次处理', () => {
  async function threeSameNameTask() {
    await touch(scanRoot, 'a/同名.pdf', 'first-content')
    await touch(scanRoot, 'b/同名.pdf', 'second-content')
    await touch(scanRoot, 'c/同名.pdf', 'third-content')
    const taskId = await scannedTask()
    return { taskId, items: service.listProposals(taskId).items.filter((item) => item.fileName.endsWith('同名.pdf'))
      .sort((a, b) => a.fromPath.localeCompare(b.fromPath)) }
  }

  it('一条清单里指定保留原名、改名和留在原地，一次解决全部冲突（BR-01、DC-06）', async () => {
    const { taskId, items } = await threeSameNameTask()
    assert.equal(items.length, 3)
    const [first, second, third] = items
    assert.ok(first && second && third)
    assert.equal(first.targetPath, second.targetPath)
    assert.equal(second.targetPath, third.targetPath)
    assert.equal(service.listConflicts(taskId).items.filter((item) => !item.resolved).length, 2)
    assert.equal(new Set(items.map((item) => item.status)).size, 2, '组内只应有一条待确认、其余为冲突')
    const before = await snapshotTree(scanRoot)

    const result = await service.resolveConflictGroup(taskId, {
      targetPath: first.targetPath,
      entries: [
        { proposalId: first.id, action: 'rename' },
        { proposalId: second.id, action: 'keep' },
        { proposalId: third.id, action: 'stay' },
      ],
    })
    assert.ok(result.items.length >= 2)
    assert.ok(result.items.every((item) => item.resolved))
    const after = new Map(service.listProposals(taskId).items.map((item) => [item.id, item]))
    assert.equal(after.get(first.id)?.status, 'pending')
    assert.notEqual(after.get(first.id)?.targetPath, first.targetPath)
    assert.match(after.get(first.id)!.targetPath, /同名 \(\d+\)\.pdf$/)
    assert.equal(after.get(second.id)?.status, 'pending')
    assert.equal(after.get(second.id)?.targetPath, first.targetPath)
    assert.equal(after.get(third.id)?.status, 'excluded')
    assert.equal(service.listConflicts(taskId).items.filter((item) => !item.resolved).length, 0)
    assert.deepEqual(await service.detectConflicts(taskId), { created: 0, unresolved: 0 })
    assert.deepEqual(await snapshotTree(scanRoot), before, '处理同名组只写建议层')

    service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [first.id, second.id] }])
    const report = await service.execute(taskId)
    assert.equal(report.counts.success, 2)
    assert.equal(report.counts.failed, 0)
  })

  it('目标已有同名文件时不允许 keep，只能改名或留在原地', async () => {
    await touch(scanRoot, 'a/同名.pdf', 'first-content')
    await touch(scanRoot, 'b/同名.pdf', 'second-content')
    const taskId = await scannedTask()
    const items = service.listProposals(taskId).items.filter((item) => item.fileName.endsWith('同名.pdf'))
      .sort((a, b) => a.fromPath.localeCompare(b.fromPath))
    const [first, second] = items
    assert.ok(first && second)
    await touch(join(scanRoot, '未归类'), '同名.pdf', 'existing-content')
    await service.detectConflicts(taskId)
    const before = await snapshotTree(scanRoot)

    await assert.rejects(
      service.resolveConflictGroup(taskId, {
        targetPath: first.targetPath,
        entries: [
          { proposalId: first.id, action: 'keep' },
          { proposalId: second.id, action: 'stay' },
        ],
      }),
      { code: 'E_NAME_CONFLICT' },
    )

    await service.resolveConflictGroup(taskId, {
      targetPath: first.targetPath,
      entries: [
        { proposalId: first.id, action: 'stay' },
        { proposalId: second.id, action: 'rename' },
      ],
    })
    const after = new Map(service.listProposals(taskId).items.map((item) => [item.id, item]))
    assert.equal(after.get(first.id)?.status, 'excluded')
    assert.equal(after.get(second.id)?.status, 'pending')
    assert.match(after.get(second.id)!.targetPath, /同名 \(\d+\)\.pdf$/)
    assert.notEqual(after.get(second.id)?.targetPath, first.targetPath)
    assert.equal(service.listConflicts(taskId).items.filter((item) => !item.resolved).length, 0)
    assert.deepEqual(await snapshotTree(scanRoot), before, '处理同名组不覆盖已有文件')
  })

  it('重复 keep 或清单成员已变化时整体拒绝，不留下部分修改', async () => {
    const { taskId, items } = await threeSameNameTask()
    const [first, second, third] = items
    assert.ok(first && second && third)
    const before = new Map(service.listProposals(taskId).items.map((item) => [item.id, { status: item.status, targetPath: item.targetPath }]))

    await assert.rejects(
      service.resolveConflictGroup(taskId, {
        targetPath: first.targetPath,
        entries: [
          { proposalId: first.id, action: 'keep' },
          { proposalId: second.id, action: 'keep' },
          { proposalId: third.id, action: 'stay' },
        ],
      }),
      { code: 'E_INVALID_ARGUMENT' },
    )
    await assert.rejects(
      service.resolveConflictGroup(taskId, {
        targetPath: first.targetPath,
        entries: [
          { proposalId: first.id, action: 'stay' },
          { proposalId: 'missing-proposal', action: 'stay' },
        ],
      }),
      { code: 'E_TASK_STATE_INVALID' },
    )
    const after = new Map(service.listProposals(taskId).items.map((item) => [item.id, { status: item.status, targetPath: item.targetPath }]))
    assert.deepEqual(after, before, '被拒绝的组处理不能产生部分修改')
  })
})

