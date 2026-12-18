/** P06：失败项重试，只重试失败项，成功项不重复执行。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { DomainError } from '../src/domain/errors.ts'
import { NodeFileOps, type FileOps, type FileStat } from '../src/domain/file-ops.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

/** 第一次改名为 E_PERMISSION_DENIED，之后恢复正常；用于制造一条失败项。 */
class FlakyFileOps implements FileOps {
  private failedOnce = false
  private readonly inner = new NodeFileOps()

  statFile(path: string): Promise<FileStat | null> {
    return this.inner.statFile(path)
  }
  hashFile(path: string): Promise<string> {
    return this.inner.hashFile(path)
  }
  async renameNoOverwrite(from: string, to: string): Promise<void> {
    if (!this.failedOnce) {
      this.failedOnce = true
      throw new DomainError('E_PERMISSION_DENIED', '模拟一次权限拦截', { from, to })
    }
    return this.inner.renameNoOverwrite(from, to)
  }
  copyFile(from: string, to: string): Promise<void> {
    return this.inner.copyFile(from, to)
  }
  unlink(path: string): Promise<void> {
    return this.inner.unlink(path)
  }
  ensureDir(dir: string): Promise<void> {
    return this.inner.ensureDir(dir)
  }
  pruneEmptyDirs(dir: string, stopRoots: readonly string[]): Promise<void> {
    return this.inner.pruneEmptyDirs(dir, stopRoots)
  }
  flushFile(path: string): Promise<void> {
    return this.inner.flushFile(path)
  }
  flushDirectory(path: string): Promise<void> {
    return this.inner.flushDirectory(path)
  }
  tempNameFor(targetPath: string): string {
    return this.inner.tempNameFor(targetPath)
  }
}

let workDir: string
let db: Database

beforeEach(async () => {
  workDir = await makeTempDir('folio-retry-')
  db = openDatabase(join(workDir, 'folio.db'))
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('retryExecution', () => {
  it('全部已确认文件一次执行，失败项单独重试，另一目录成功项不重复', async () => {
    const roots = [join(workDir, 'A'), join(workDir, 'B')]
    const service = new TaskService(db, fakePolicy(), undefined, new FlakyFileOps())
    await touch(roots[0]!, '实验一.txt', '实验内容')
    await touch(roots[1]!, '实验二.txt', '实验内容')
    const task = await service.createTask({ rangeRoots: roots })
    await scanAndWait(service, task.id)
    const proposalIds = service.listProposals(task.id).items.map((item) => item.id)
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds }])
    const first = await service.execute(task.id)
    assert.equal(first.counts.failed, 1)
    assert.equal(first.counts.success, 1)
    assert.ok(first.items.some((item) => item.fromPath === join(roots[1]!, '实验二.txt') && item.result === 'success'))
    assert.equal(service.getTask(task.id).status, 'partially_failed')
    const retry = await service.retryExecution(task.id, first.executionId)
    assert.equal(retry.counts.success, 1)
    assert.equal(retry.counts.failed, 0)
    assert.equal(service.getTask(task.id).status, 'completed')
  })

  it('只重试失败项，成功后任务状态变 completed', async () => {
    const root = await makeTempDir('folio-retry-root-')
    const service = new TaskService(db, fakePolicy(), undefined, new FlakyFileOps())
    try {
      await touch(root, '实验一.txt', '实验内容')
      await touch(root, '实验二.txt', '实验内容')
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])

      const first = await service.execute(task.id)
      assert.equal(first.counts.success, 1)
      assert.equal(first.counts.failed, 1)
      assert.equal(service.getTask(task.id).status, 'partially_failed')

      const retry = await service.retryExecution(task.id, first.executionId)
      assert.equal(retry.counts.success, 1)
      assert.equal(retry.counts.failed, 0)
      assert.equal(service.getTask(task.id).status, 'completed')
      assert.notEqual(retry.executionId, first.executionId)

      const batches = service.listExecutions(task.id).items
      assert.equal(batches.length, 2)
      assert.equal(batches[0]?.status, 'completed')
      assert.equal(batches[1]?.status, 'partially_failed')
    } finally {
      await cleanup(root)
    }
  })

  it('没有失败项时返回 E_INVALID_ARGUMENT', async () => {
    const root = await makeTempDir('folio-retry-root-')
    const service = new TaskService(db, fakePolicy())
    try {
      await touch(root, '实验一.txt', '实验内容')
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
      const report = await service.execute(task.id)
      await assert.rejects(service.retryExecution(task.id, report.executionId), {
        code: 'E_INVALID_ARGUMENT',
      })
    } finally {
      await cleanup(root)
    }
  })
})
