/** D-03 拆批：超过单批上限时任务保持 ready，可继续下一批。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { realpath, utimes, stat, unlink, writeFile } from 'node:fs/promises'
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

  it('源文件缺失时保留失败记录，下批能处理其余文件', async () => {
    await withTwoFiles(async (taskId, paths, ids) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: ids }])
      await unlink(paths[0]!)
      const first = await service.execute(taskId, { limit: 1 })
      assert.equal(first.counts.failed, 1)
      assert.equal(service.getExecution(taskId, first.executionId).counts.failed, 1)
      const next = await service.execute(taskId, { limit: 1 })
      assert.equal(next.items[0]?.proposalId, ids[1])
      assert.equal(next.counts.success, 1)
      assert.equal(service.getTask(taskId).status, 'partially_failed')
    })
  })

  it('旧版任务缺少扫描哈希时要求重新扫描', async () => {
    await withTwoFiles(async (taskId, paths, ids) => {
      db.prepare('UPDATE files SET content_hash = NULL WHERE task_id = ?').run(taskId)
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

  it('已完成的批次可独立撤销，并保留余下批次的实际状态', async () => {
    await withTwoFiles(async (taskId, _paths, ids, dest) => {
      service.patchProposals(taskId, [{ op: 'confirm', proposalIds: ids }])
      const first = await service.execute(taskId, { limit: 1 })
      assert.equal((await service.revert(taskId, { executionId: first.executionId })).result, 'completed')
      assert.equal(service.getTask(taskId).status, 'ready')
      const second = await service.execute(taskId, { limit: 1 })
      assert.equal(second.items[0]?.proposalId, ids[1])
      assert.ok(await stat(join(dest, 'b.txt')))
      assert.equal(service.getTask(taskId).status, 'completed')
      assert.equal((await service.revert(taskId, { executionId: second.executionId })).result, 'completed')
      assert.equal(service.getTask(taskId).status, 'reverted')
    })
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
