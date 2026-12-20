/**
 * 撤销（FR-11 / FR-12）：反向事务、哈希核对、窗口与重复撤销。
 *
 * 关键约束：
 * - BR-09：内容被修改或原位置被占用时标 notRecoverable，绝不覆盖；
 * - D-02：超出窗口拒绝；
 * - 同一批次只允许撤销一次。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import { listRecoveryReviews } from '../src/domain/recovery-review.ts'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rmdir, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { DomainError } from '../src/domain/errors.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { Journal } from '../src/domain/journal.ts'
import { TaskService } from '../src/domain/service.ts'
import { TaskState } from '../src/domain/task-state.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

let workDir: string
let scanRoot: string
let db: Database
let service: TaskService

class OccupiedFileOps extends NodeFileOps {
  readonly attempts: string[] = []
  private readonly blocked: ReadonlySet<string>
  private readonly occupiedCode: string

  constructor(blocked: ReadonlySet<string>, occupiedCode = 'EPERM') {
    super()
    this.blocked = blocked
    this.occupiedCode = occupiedCode
  }

  override async renameNoOverwrite(from: string, to: string): Promise<void> {
    this.attempts.push(from)
    if (this.blocked.has(from)) {
      if (this.occupiedCode === 'E_FILE_OCCUPIED') throw new DomainError('E_FILE_OCCUPIED', '文件被占用')
      throw Object.assign(new Error('文件被其他程序占用'), { code: this.occupiedCode })
    }
    await super.renameNoOverwrite(from, to)
  }
}

beforeEach(async () => {
  workDir = await makeTempDir('folio-revert-work-')
  scanRoot = await makeTempDir('folio-revert-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())

  await touch(scanRoot, '实验一-实验报告.pdf', 'exp-1')
  await touch(scanRoot, '实验二-实验报告.pdf', 'exp-2')
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(scanRoot)
})

async function executeAll(): Promise<{ taskId: string; executionId: string; targets: string[] }> {
  const task = await service.createTask({ rangeRoots: [scanRoot] })
  await scanAndWait(service, task.id)
  const page = service.listProposals(task.id)
  const ids = page.items.map((item) => item.id)
  const targets = page.items.map((item) => item.targetPath)
  service.patchProposals(task.id, [{ op: 'confirm', proposalIds: ids }])
  const report = await service.execute(task.id)
  assert.equal(report.status, 'completed')
  return { taskId: task.id, executionId: report.executionId, targets }
}

async function snapshotFiles(): Promise<Record<string, string>> {
  const tree = await snapshotTree(scanRoot)
  return Object.fromEntries(Object.entries(tree).filter(([, entry]) => entry !== 'dir'))
}

describe('撤销成功路径', () => {
  it('FR-13/14：按内容查找跟随移动与撤销，返回可定位的现有路径', async () => {
    const { taskId, executionId, targets } = await executeAll()
    db.prepare('UPDATE proposals SET keywords = ? WHERE task_id = ?').run('["电磁感应"]', taskId)
    const locate = async () => {
      const { items } = await service.search({ query: '电磁感应', scope: { type: 'records' } })
      assert.equal(items.length, 2)
      assert.ok(items.every((item) => !item.stale))
      return items.map((item) => item.path).sort()
    }
    assert.deepEqual(await locate(), targets.sort())
    await service.revert(taskId, { executionId })
    assert.deepEqual(await locate(), ['实验一-实验报告.pdf', '实验二-实验报告.pdf'].map((name) => join(scanRoot, name)).sort())
  })

  it('文件回到原路径，反向事务写入日志并记录 revert_runs', async () => {
    const before = await snapshotTree(scanRoot)
    const { taskId, executionId } = await executeAll()

    const moved = await snapshotTree(scanRoot)
    assert.notDeepEqual(moved, before)

    const report = await service.revert(taskId, { executionId })
    assert.equal(report.result, 'completed')
    assert.equal(report.items.length, 2)
    assert.ok(report.items.every((item) => item.result === 'reverted'))
    // SRS 5.4：执行撤销后任务进入终态 reverted。
    assert.equal(service.getTask(taskId).status, 'reverted')

    const after = await snapshotTree(scanRoot)
    assert.ok(Object.keys(after).includes(join(scanRoot, '实验一-实验报告.pdf')))
    assert.ok(Object.keys(after).includes(join(scanRoot, '实验二-实验报告.pdf')))

    // 事务类型由 prepare 行的 op 标识（rename / deleteSource 仍记录具体步骤）。
    const reverts = db
      .prepare(
        `SELECT COUNT(*) AS n FROM journal
         WHERE state = 'committed'
           AND execution_item_id IN (SELECT execution_item_id FROM journal WHERE op = 'revertMove' AND state = 'prepare')`,
      )
      .get() as { n: number }
    assert.equal(reverts.n, 2)

    const run = db
      .prepare('SELECT result FROM revert_runs WHERE id = ?')
      .get(report.revertId) as { result: string }
    assert.equal(run.result, 'completed')
  })
})

describe('分类目录随撤销清理', () => {
  it('撤销后删除空分类目录，并逐级清理空父目录（空子目录视为空）', async () => {
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    await scanAndWait(service, task.id)
    const items = service.listProposals(task.id).items
    const targetDir = join(scanRoot, '教学相关', '作业')
    service.patchProposals(task.id, [{ op: 'setTarget', targetPath: targetDir, proposalIds: items.map((item) => item.id) }])
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: items.map((item) => item.id) }])
    const report = await service.execute(task.id)
    assert.equal(report.status, 'completed')
    assert.ok(existsSync(targetDir))
    await mkdir(join(targetDir, '空文件夹', '更深'), { recursive: true })

    const revert = await service.revert(task.id, { executionId: report.executionId })
    assert.equal(revert.result, 'completed')
    assert.equal(existsSync(join(scanRoot, '教学相关')), false)
    assert.ok(existsSync(scanRoot), '授权根目录必须保留')
    assert.ok(existsSync(join(scanRoot, '实验一-实验报告.pdf')) && existsSync(join(scanRoot, '实验二-实验报告.pdf')))
  })

  it('目录内仍有其他批次文件时保留，撤销最后一批后才删除', async () => {
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    await scanAndWait(service, task.id)
    const items = service.listProposals(task.id).items
    const targetDir = join(scanRoot, '未归类')
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [items[0]!.id] }])
    const first = await service.execute(task.id)
    service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [items[1]!.id] }])
    const second = await service.execute(task.id)
    assert.ok(existsSync(targetDir))

    const firstRevert = await service.revert(task.id, { executionId: first.executionId })
    assert.equal(firstRevert.result, 'completed')
    assert.ok(existsSync(targetDir), '其他批次仍有文件时不能删除分类目录')

    const secondRevert = await service.revert(task.id, { executionId: second.executionId })
    assert.equal(secondRevert.result, 'completed')
    assert.equal(existsSync(targetDir), false)
  })

  it('目录中存在非本次整理的文件时保留目录和文件', async () => {
    const { taskId, executionId } = await executeAll()
    const extra = await touch(scanRoot, '未归类/其他资料.txt', 'keep')
    const report = await service.revert(taskId, { executionId })
    assert.equal(report.result, 'completed')
    assert.ok(existsSync(join(scanRoot, '未归类')))
    assert.equal(await readFile(extra, 'utf8'), 'keep')
  })

  it('授权根目录即使为空也不会被清理', async () => {
    const empty = join(scanRoot, '空分类')
    await mkdir(join(empty, '子目录'), { recursive: true })
    await new NodeFileOps().pruneEmptyDirs(empty, [scanRoot])
    assert.equal(existsSync(empty), false)
    assert.ok(existsSync(scanRoot))
  })

  it('目录内存在符号链接或目录联接时保守保留', async () => {
    const category = join(scanRoot, '含链接分类')
    const outside = join(workDir, '链接目标')
    await mkdir(category, { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, join(category, '链接'), process.platform === 'win32' ? 'junction' : 'dir')
    try {
      await new NodeFileOps().pruneEmptyDirs(category, [scanRoot])
      assert.ok(existsSync(category))
      assert.ok(existsSync(outside))
    } finally {
      await rmdir(join(category, '链接'))
    }
  })
})

describe('BR-09：内容变化与占用', () => {
  it('历史提交缺少校验值时不允许盲目撤销', async () => {
    const { taskId, executionId } = await executeAll()
    db.prepare("UPDATE journal SET content_hash = NULL WHERE state = 'committed'").run()
    const report = await service.revert(taskId, { executionId })
    assert.equal(report.items.length, 2)
    for (const item of report.items) assert.equal(item.code, 'E_UNDO_CONFLICT')
  })

  it('执行后内容被修改：标 notRecoverable，文件不被覆盖', async () => {
    const { taskId, executionId } = await executeAll()
    const target = join(scanRoot, '未归类', '实验一-实验报告.pdf')
    await touch(scanRoot, '未归类/实验一-实验报告.pdf', 'USER-EDITED')

    const report = await service.revert(taskId, { executionId })
    const item = report.items[0]!
    assert.equal(item.result, 'notRecoverable')
    assert.equal(item.code, 'E_UNDO_CONFLICT')
    const batch = service.listExecutions(taskId).items[0]!
    assert.deepEqual(batch.revert?.items.find(i => i.executionItemId === item.executionItemId), item)
    const anomaly = { executionItemId: item.executionItemId, fromPath: '', toPath: '', reason: '记录为已完成，但目标哈希与日志不一致' }
    const review = { scanned: 1, completed: 0, rolledBack: 0, kept: 1, unknown: 0, actions: [], anomalies: [anomaly] }
    assert.equal(listRecoveryReviews(db, review).length, 0)
    anomaly.reason = '记录为已完成，但源文件仍存在'
    assert.equal(listRecoveryReviews(db, review).length, 1)
    assert.equal(await (await import('node:fs/promises')).readFile(target, 'utf8'), 'USER-EDITED')
  })

  it('FR-12：目标改名后按原路径无法找到，原因随文件展示且不重复列入恢复', async () => {
    const { taskId, executionId, targets } = await executeAll()
    class MissingTargetOps extends NodeFileOps {
      override async statFile(path: string) {
        return path === targets[0] ? null : super.statFile(path)
      }
    }
    service = new TaskService(db, fakePolicy(), undefined, new MissingTargetOps())
    await service.revert(taskId, { executionId })
    const batch = service.listExecutions(taskId).items[0]!
    const id = batch.items.find(file => file.toPath === targets[0])!.id
    const item = batch.revert?.items.find(file => file.executionItemId === id)
    assert.equal(item?.result, 'notRecoverable')
    assert.match(item?.reason ?? '', /可能已改名/)
    const anomalies = [{ executionItemId: id, fromPath: '', toPath: targets[0]!, reason: '记录为已完成，但目标文件不存在' }]
    assert.equal(listRecoveryReviews(db, { scanned: 1, completed: 0, rolledBack: 0, kept: 1, unknown: 0, actions: [], anomalies }).length, 0)
  })

  it('原位置被占用：标 notRecoverable，不覆盖原位置文件', async () => {
    const { taskId, executionId } = await executeAll()
    await touch(scanRoot, '实验一-实验报告.pdf', 'OCCUPIED')

    const report = await service.revert(taskId, { executionId })
    const blocked = report.items.find((item) => item.code === 'E_NAME_CONFLICT')
    assert.ok(blocked, '应存在因占用而无法恢复的项')
    assert.equal(blocked.result, 'notRecoverable')

    const content = await (await import('node:fs/promises')).readFile(join(scanRoot, '实验一-实验报告.pdf'), 'utf8')
    assert.equal(content, 'OCCUPIED')

    // 另一个未受影响的文件仍应被撤销
    assert.ok(report.items.some((item) => item.result === 'reverted'))
    assert.equal(report.result, 'partially_completed')
  })
})

describe('批次与窗口约束', () => {
  it('同一批次不能撤销两次', async () => {
    const { taskId, executionId } = await executeAll()
    await service.revert(taskId, { executionId })
    await assert.rejects(service.revert(taskId, { executionId }), { code: 'E_TASK_STATE_INVALID' })
  })

  it('超出撤销窗口返回 E_UNDO_WINDOW_EXPIRED（D-02）', async () => {
    const { taskId, executionId } = await executeAll()
    const old = new Date(Date.now() - 3 * 24 * 3600_000).toISOString()
    db.prepare('UPDATE execution_items SET finished_at = ? WHERE task_id = ?').run(old, taskId)

    await assert.rejects(service.revert(taskId, { executionId }), { code: 'E_UNDO_WINDOW_EXPIRED' })
  })

  it('不存在的批次返回 E_INVALID_ARGUMENT', async () => {
    const { taskId } = await executeAll()
    await assert.rejects(service.revert(taskId, { executionId: 'nope' }), { code: 'E_INVALID_ARGUMENT' })
  })

  it('recoverableOnly 模式：不可恢复项标 skipped 而不是 notRecoverable', async () => {
    const { taskId, executionId } = await executeAll()
    await touch(scanRoot, '未归类/实验一-实验报告.pdf', 'EDITED')

    const report = await service.revert(taskId, { executionId, mode: 'recoverableOnly' })
    const skipped = report.items.find((item) => item.result === 'skipped')
    assert.ok(skipped, '可恢复模式下不可恢复项应为 skipped')
    assert.equal(report.result, 'partially_completed')
  })
})

describe('FR-12：撤销失败与重试', () => {
  const retryHint = /文件可能正被其他程序占用，关闭后重试$/
  const fullyReverted = { code: 'E_TASK_STATE_INVALID', message: '该批次的可恢复项已全部撤销' }

  it('EPERM 全失败保持任务状态，仍被占用时也可以再次尝试', async () => {
    const { taskId, executionId, targets } = await executeAll()
    const before = service.getTask(taskId)
    const occupied = new OccupiedFileOps(new Set(targets))
    service = new TaskService(db, fakePolicy(), undefined, occupied)

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const report = await service.revert(taskId, { executionId })
      assert.equal(report.result, 'failed')
      assert.equal(report.items.length, 2)
      for (const item of report.items) {
        assert.equal(item.result, 'failed')
        assert.equal(item.code, 'E_PERMISSION_DENIED')
        assert.match(item.reason ?? '', retryHint)
      }
      assert.deepEqual(service.getTask(taskId), before)
      assert.deepEqual(service.getRevert(taskId, report.revertId), report)
      assert.equal(service.listExecutions(taskId).items[0]?.revert?.revertId, report.revertId)
    }
    assert.equal(occupied.attempts.length, 4)
    const rollback = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE state = 'rolledBack' AND error_code = 'E_PERMISSION_DENIED'").get()
    assert.equal(rollback?.n, 4)
  })

  it('解除占用后可以重试旧版误标为 reverted 的失败批次', async () => {
    const originalFiles = await snapshotFiles()
    const { taskId, executionId, targets } = await executeAll()
    const occupied = new OccupiedFileOps(new Set(targets), 'E_FILE_OCCUPIED')
    service = new TaskService(db, fakePolicy(), undefined, occupied)
    const failed = await service.revert(taskId, { executionId })
    assert.equal(failed.result, 'failed')
    assert.equal(failed.items.length, 2)
    for (const item of failed.items) {
      assert.equal(item.code, 'E_FILE_OCCUPIED')
      assert.match(item.reason ?? '', retryHint)
    }
    // 旧版全失败后也会写入 reverted。
    new TaskState(db).completeRevert(taskId)

    service = new TaskService(db, fakePolicy())
    const report = await service.revert(taskId, { executionId })
    assert.equal(report.result, 'completed')
    assert.equal(report.items.length, 2)
    assert.equal(service.getTask(taskId).status, 'reverted')
    assert.deepEqual(await snapshotFiles(), originalFiles)
  })

  it('所有成功项已还原时明确拒绝，也不能把反向移动当成整理批次撤销', async () => {
    const { taskId, executionId } = await executeAll()
    const report = await service.revert(taskId, { executionId })
    assert.equal(report.result, 'completed')
    await assert.rejects(service.revert(taskId, { executionId }), fullyReverted)
    await assert.rejects(service.revert(taskId, { executionId: report.revertId }), { code: 'E_INVALID_ARGUMENT' })
    assert.equal(service.listExecutions(taskId).items.length, 1)
  })

  it('部分撤销不会把整个任务标为已撤销，重试只移动失败项', async () => {
    const { taskId, executionId, targets } = await executeAll()
    const [blockedTarget] = targets as [string, string]
    service = new TaskService(db, fakePolicy(), undefined, new OccupiedFileOps(new Set([blockedTarget])))
    const partial = await service.revert(taskId, { executionId })
    assert.equal(partial.result, 'partially_completed')
    assert.equal(service.getTask(taskId).status, 'completed')
    const failed = partial.items.find((item) => item.result === 'failed')
    assert.ok(failed)
    assert.equal(partial.items.filter((item) => item.result === 'reverted').length, 1)

    const available = new OccupiedFileOps(new Set())
    service = new TaskService(db, fakePolicy(), undefined, available)
    const retry = await service.revert(taskId, { executionId })
    assert.equal(retry.result, 'completed')
    assert.equal(service.getTask(taskId).status, 'reverted')
    assert.deepEqual(retry.items.map((item) => item.executionItemId), [failed.executionItemId])
    assert.deepEqual(available.attempts, [blockedTarget])
    await assert.rejects(service.revert(taskId, { executionId }), fullyReverted)
  })

  for (const mode of ['all', 'recoverableOnly'] as const) {
    it(`${mode} 模式下暂不可恢复的项解除冲突后可以重试`, async () => {
      const { taskId, executionId } = await executeAll()
      const original = await touch(scanRoot, '实验一-实验报告.pdf', 'OCCUPIED')
      const first = await service.revert(taskId, { executionId, mode })
      const blocked = first.items.find((item) => item.code === 'E_NAME_CONFLICT')
      assert.equal(blocked?.result, mode === 'all' ? 'notRecoverable' : 'skipped')
      await unlink(original)
      const retry = await service.revert(taskId, { executionId, mode })
      assert.equal(retry.result, 'completed')
      assert.deepEqual(retry.items.map((item) => item.executionItemId), [blocked?.executionItemId])
      const history = service.listExecutions(taskId).items[0]!.revert!.items
      assert.equal(history.length, 2)
      assert.ok(history.every(item => item.result === 'reverted'))
    })
  }

  it('并发撤销同一任务时只允许一次开始移动', async () => {
    const { taskId, executionId } = await executeAll()
    const first = service.revert(taskId, { executionId })
    await assert.rejects(service.revert(taskId, { executionId }), { code: 'E_TASK_BUSY' })
    assert.equal((await first).result, 'completed')
  })

  it('重试使用原批次的窗口，即使最早完成的项已经还原', async () => {
    const { taskId, executionId, targets } = await executeAll()
    service = new TaskService(db, fakePolicy(), undefined, new OccupiedFileOps(new Set(targets.slice(0, 1))))
    const first = await service.revert(taskId, { executionId })
    const restored = first.items.find((item) => item.result === 'reverted')
    assert.ok(restored)
    db.prepare('UPDATE execution_items SET finished_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 3 * 24 * 3600_000).toISOString(), restored.executionItemId)
    await assert.rejects(service.revert(taskId, { executionId }), { code: 'E_UNDO_WINDOW_EXPIRED' })
  })

  it('正常批次的 101 项均可成功撤销', async () => {
    for (let index = 0; index < 99; index += 1) {
      await touch(scanRoot, `批次${index}-实验报告.txt`, `取样记录 ${index}`)
    }
    const originalFiles = await snapshotFiles()
    const { taskId, executionId } = await executeAll()
    const report = await service.revert(taskId, { executionId })
    assert.equal(report.result, 'completed')
    assert.equal(report.items.length, 101)
    assert.ok(report.items.every((item) => item.result === 'reverted'))
    assert.equal(service.getTask(taskId).status, 'reverted')
    assert.deepEqual(await snapshotFiles(), originalFiles)
  })
})
