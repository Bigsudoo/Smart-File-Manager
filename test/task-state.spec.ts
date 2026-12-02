import assert from 'node:assert/strict'
import { it } from 'node:test'
import { openDatabase } from '../src/domain/db.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

it('BR-10：前一次执行占用文件操作时，另一服务实例不能执行或重试', { timeout: 15_000 }, async () => {
  const root = await makeTempDir('folio-claim-execution-')
  const db = openDatabase(':memory:')
  const policy = fakePolicy()
  let entered!: () => void
  let release!: () => void
  const started = new Promise<void>((resolve) => { entered = resolve })
  const blocked = new Promise<void>((resolve) => { release = resolve })
  let renameCalls = 0
  const ops = new class extends NodeFileOps {
    override async renameNoOverwrite(from: string, to: string): Promise<void> {
      renameCalls += 1
      entered()
      await blocked
      await super.renameNoOverwrite(from, to)
    }
  }()
  const first = new TaskService(db, policy, undefined, ops)
  const second = new TaskService(db, policy, undefined, ops)

  try {
    await touch(root, '实验报告.txt', '已完成实验并记录结果。')
    const task = await first.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(first, task.id)).status, 'completed')
    const [proposal] = first.listProposals(task.id).items
    assert.ok(proposal)
    first.patchProposals(task.id, [{ op: 'confirm', proposalIds: [proposal.id] }])

    const execution = first.execute(task.id)
    try {
      await Promise.race([started, execution.then(() => assert.fail('应停在文件操作内'))])
      await assert.rejects(second.execute(task.id), { code: 'E_TASK_BUSY' })
      await assert.rejects(second.retryExecution(task.id, 'another-execution'), { code: 'E_TASK_BUSY' })
      assert.equal(renameCalls, 1)
    } finally {
      release()
      assert.equal((await execution).counts.success, 1)
    }
    assert.equal(renameCalls, 1)
  } finally {
    db.close()
    await cleanup(root)
  }
})
