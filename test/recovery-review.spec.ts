import { afterEach, beforeEach, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { MoveTransaction, SimulatedCrash } from '../src/domain/executor.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { Journal } from '../src/domain/journal.ts'
import { listRecoveryReviews, resolveRecoveryReview } from '../src/domain/recovery-review.ts'
import { RecoveryService } from '../src/domain/recovery.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, seedConfirmedProposal, touch } from './helpers.ts'

let root: string
let db: Database
let journal: Journal
const ops = new NodeFileOps()

beforeEach(async () => {
  root = await realpath(await makeTempDir('folio-recovery-review-'))
  db = openDatabase(':memory:')
  journal = new Journal(db)
})

afterEach(async () => {
  db.close()
  await cleanup(root)
})

async function fixture(location: 'from' | 'to', owned = true) {
  const fromPath = join(root, 'original.txt')
  const toPath = join(root, 'target.txt')
  const path = await touch(root, location === 'from' ? 'original.txt' : 'target.txt', '测试恢复内容')
  const contentHash = await ops.hashFile(path)
  const executionItemId = 'pending-move'
  const { taskId, proposalId } = seedConfirmedProposal(db, { fromPath, toPath })
  db.prepare('UPDATE tasks SET range_roots = ?, status = ? WHERE id = ?')
    .run(JSON.stringify([{ path: root }]), owned ? 'partially_failed' : 'executing', taskId)
  if (owned) {
    db.prepare(`INSERT INTO execution_items (id, task_id, proposal_id, execution_id, from_path, to_path, result, error_code)
      VALUES (?, ?, ?, 'batch', ?, ?, 'failed', 'E_MOVE_STATE_UNKNOWN')`).run(executionItemId, taskId, proposalId, fromPath, toPath)
  }
  const data = { executionItemId, op: 'move' as const, mode: 'rename' as const, fromPath, toPath, contentHash }
  journal.append({ ...data, state: 'prepare' })
  const latest = journal.append({ ...data, state: 'unknown', reason: '未找到可靠结果' })
  return { path, taskId, fromPath, toPath, executionItemId, expectedSequence: latest.seq }
}

it('启动时用落盘的所属任务恢复改名后崩溃的执行批次', async () => {
  const fromPath = await touch(root, 'interrupted.txt', '崩溃测试内容')
  const toPath = join(root, 'moved.txt')
  const { taskId, proposalId } = seedConfirmedProposal(db, { fromPath, toPath })
  db.prepare("UPDATE tasks SET status = 'executing' WHERE id = ?").run(taskId)
  const move = new MoveTransaction(db, ops, journal, {
    afterRename: async () => { throw new SimulatedCrash('afterRename') },
  })
  await assert.rejects(move.run({ taskId, proposalId, executionId: 'owned-batch', fromPath, toPath }), SimulatedCrash)
  assert.equal(db.prepare("SELECT result FROM execution_items WHERE execution_id = 'owned-batch'").get()?.result, 'pending')
  const service = new TaskService(db, fakePolicy())
  await service.recover()
  assert.equal(service.getExecution(taskId, 'owned-batch').counts.success, 1)
  assert.equal(service.getTask(taskId).status, 'completed')
  assert.equal(await readFile(toPath, 'utf8'), '崩溃测试内容')
  await assert.rejects(readFile(fromPath), { code: 'ENOENT' })
})

it('目标已校验且源路径为空时，只补写完成记录，不移动文件', async () => {
  const data = await fixture('to')
  const [review] = listRecoveryReviews(db)
  assert.equal(review?.taskId, data.taskId)
  assert.equal(review?.canResolve, true)
  const result = await resolveRecoveryReview(db, ops, journal, fakePolicy(), { ...data, resolution: 'committed' })
  assert.equal(result.state, 'committed')
  assert.equal(journal.latest(data.executionItemId)?.actor, 'user')
  assert.equal(db.prepare('SELECT result FROM execution_items WHERE id = ?').get(data.executionItemId)?.result, 'success')
  assert.equal(await readFile(data.toPath, 'utf8'), '测试恢复内容')
  await assert.rejects(readFile(data.fromPath), { code: 'ENOENT' })
  await assert.rejects(resolveRecoveryReview(db, ops, journal, fakePolicy(), { ...data, resolution: 'committed' }), {
    code: 'E_TASK_STATE_INVALID',
  })
})

it('哈希不一致或目标位置已被占用时，保持未知并保留两个文件', async () => {
  const data = await fixture('from')
  await writeFile(data.fromPath, '不同内容')
  await assert.rejects(resolveRecoveryReview(db, ops, journal, fakePolicy(), { ...data, resolution: 'rolledBack' }), {
    code: 'E_UNDO_CONFLICT',
  })
  await writeFile(data.fromPath, '测试恢复内容')
  await writeFile(data.toPath, '其他文件')
  await assert.rejects(resolveRecoveryReview(db, ops, journal, fakePolicy(), { ...data, resolution: 'rolledBack' }), {
    code: 'E_UNDO_CONFLICT',
  })
  assert.equal(journal.latest(data.executionItemId)?.state, 'unknown')
  assert.equal(await readFile(data.fromPath, 'utf8'), '测试恢复内容')
  assert.equal(await readFile(data.toPath, 'utf8'), '其他文件')
})

it('原文件已校验且目标位置为空时，只补记回滚', async () => {
  const data = await fixture('from')
  const item = await resolveRecoveryReview(db, ops, journal, fakePolicy(), { ...data, resolution: 'rolledBack' })
  assert.equal(item.state, 'rolledBack')
  assert.equal(journal.latest(data.executionItemId)?.actor, 'user')
  assert.equal(await readFile(data.fromPath, 'utf8'), '测试恢复内容')
  await assert.rejects(readFile(data.toPath), { code: 'ENOENT' })
})

it('遗留孤立日志和中断任务可见，但不推断它们的归属', async () => {
  const data = await fixture('to', false)
  const reviews = listRecoveryReviews(db)
  assert.ok(reviews.some((item) => item.taskId === null && item.executionItemId === data.executionItemId && !item.canResolve))
  assert.ok(reviews.some((item) => item.taskId === data.taskId && item.state === 'interrupted'))
  await assert.rejects(resolveRecoveryReview(db, ops, journal, fakePolicy(), { ...data, resolution: 'committed' }), {
    code: 'E_TASK_STATE_INVALID',
  })
})

it('启动核对时跨卷源文件内容已变化，保留源和目标供人工核对', async () => {
  const fromPath = await touch(root, 'edited.txt', '用户后来写入的内容')
  const toPath = await touch(root, 'copied.txt', '原始内容')
  const contentHash = await ops.hashFile(toPath)
  const executionItemId = 'interrupted-copy'
  const data = { executionItemId, op: 'move' as const, mode: 'copy' as const, fromPath, toPath, contentHash }
  journal.append({ ...data, state: 'prepare' })
  journal.append({ ...data, state: 'applied' })
  const report = await new RecoveryService(ops, journal).run()
  assert.equal(report.unknown, 1)
  assert.equal(await readFile(fromPath, 'utf8'), '用户后来写入的内容')
  assert.equal(await readFile(toPath, 'utf8'), '原始内容')
})

it('后续事务已移动同一个文件时，启动核对不会把先前提交误标为异常', async () => {
  const source = await touch(root, 'a.txt', '连贯移动的同一份文件')
  const middle = join(root, 'b.txt')
  const target = join(root, 'c.txt')
  const contentHash = await ops.hashFile(source)

  async function move(executionItemId: string, fromPath: string, toPath: string) {
    const entry = { executionItemId, op: 'rename' as const, mode: 'rename' as const, fromPath, toPath, contentHash }
    journal.append({ ...entry, state: 'prepare' })
    await rename(fromPath, toPath)
    journal.append({ ...entry, state: 'applied' })
    journal.append({ ...entry, state: 'committed' })
  }
  await move('move-1', source, middle)
  await move('move-2', middle, target)
  const report = await new RecoveryService(ops, journal).run()
  assert.deepEqual(report.anomalies, [])
})
