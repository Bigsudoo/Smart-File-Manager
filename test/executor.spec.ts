/**
 * 执行器：同卷 rename 时序、冲突回滚、崩溃注入（ADR-002 §3、§4）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, parse } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { Journal } from '../src/domain/journal.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { MoveTransaction, SimulatedCrash, type ExecutorHooks } from '../src/domain/executor.ts'
import { RecoveryService } from '../src/domain/recovery.ts'
import { cleanup, makeTempDir, seedConfirmedProposal, touch } from './helpers.ts'

let dir: string
let db: Database
let journal: Journal
let ops: NodeFileOps

beforeEach(async () => {
  dir = await makeTempDir('folio-exec-')
  db = openDatabase(join(dir, 'db.sqlite'))
  journal = new Journal(db)
  ops = new NodeFileOps()
  // execution_items 对 tasks / proposals 有外键，先落一行满足约束（DC-02）。
  seedConfirmedProposal(db, {
    taskId: 't1',
    fileId: 'f1',
    proposalId: 'p1',
    fromPath: join(dir, 'seed-a.pdf'),
    toPath: join(dir, 'seed-b.pdf'),
  })
})

afterEach(async () => {
  db.close()
  await cleanup(dir)
})

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function transaction(hooks: ExecutorHooks = {}): MoveTransaction {
  return new MoveTransaction(db, ops, journal, hooks)
}

describe('同卷 rename', () => {
  it('读取哈希期间文件消失也会保留本批失败记录', async () => {
    const from = await touch(dir, 'disappears.pdf')
    const to = join(dir, 'out.pdf')
    const interrupted = new class extends NodeFileOps {
      override async hashFile(): Promise<string> {
        throw Object.assign(new Error('源文件在读取时消失'), { code: 'ENOENT' })
      }
    }()
    const result = await new MoveTransaction(db, interrupted, journal).run({
      taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to, executionId: 'batch',
    })
    assert.equal(result.result, 'failed')
    assert.equal(db.prepare('SELECT result FROM execution_items WHERE execution_id = ?').get('batch')?.result, 'failed')
    assert.equal(journal.latest(result.executionItemId), null)
  })

  it('移动后复核不一致标记未知，不计为成功', async () => {
    const from = await touch(dir, 'before.pdf', 'confirmed content')
    const to = join(dir, 'after.pdf')
    const result = await transaction({ afterRename: async () => { await writeFile(to, 'changed content') } })
      .run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to })
    assert.equal(result.result, 'failed')
    assert.equal(result.errorCode, 'E_MOVE_STATE_UNKNOWN')
    assert.equal(journal.latest(result.executionItemId)?.state, 'unknown')
    const stored = db.prepare('SELECT result FROM execution_items WHERE id = ?').get(result.executionItemId)
    assert.equal(stored?.result, 'failed')
  })

  it('成功时：文件落位、源消失、日志三段式齐全', async () => {
    const from = await touch(dir, 'src/实验报告.pdf', 'hello')
    const to = join(dir, 'dst', '实验报告.pdf')

    const result = await transaction().run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to })

    assert.equal(result.result, 'success')
    assert.equal(await exists(from), false)
    assert.equal(await readFile(to, 'utf8'), 'hello')
    assert.equal(journal.latest(result.executionItemId)?.state, 'committed')

    const states = db
      .prepare('SELECT state FROM journal WHERE execution_item_id = ? ORDER BY seq')
      .all(result.executionItemId) as Array<{ state: string }>
    assert.deepEqual(states.map((row) => row.state), ['prepare', 'applied', 'committed'])

    const item = db
      .prepare('SELECT result FROM execution_items WHERE id = ?')
      .get(result.executionItemId) as { result: string }
    assert.equal(item.result, 'success')
  })

  it('目标已存在时回滚，源文件不受影响（BR-02）', async () => {
    const from = await touch(dir, 'a.pdf', 'A')
    const to = await touch(dir, 'b.pdf', 'B')

    const result = await transaction().run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to })

    assert.equal(result.result, 'failed')
    assert.equal(result.errorCode, 'E_NAME_CONFLICT')
    assert.equal(await readFile(from, 'utf8'), 'A')
    assert.equal(await readFile(to, 'utf8'), 'B')
    assert.equal(journal.latest(result.executionItemId)?.state, 'rolledBack')
  })

  it('prepare 后崩溃：文件仍原地，恢复判定为未执行', async () => {
    const from = await touch(dir, 'c.pdf', 'C')
    const to = join(dir, 'moved', 'c.pdf')
    const hooks: ExecutorHooks = {
      afterPrepare: async () => {
        throw new SimulatedCrash('afterPrepare')
      },
    }

    await assert.rejects(
      transaction(hooks).run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to }),
      SimulatedCrash,
    )

    const pending = journal.listPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.state, 'prepare')
    assert.equal(await readFile(from, 'utf8'), 'C')

    const report = await new RecoveryService(ops, journal).run()
    assert.equal(report.rolledBack, 1)
    assert.equal(journal.latest(pending[0]!.executionItemId)?.state, 'rolledBack')
    assert.equal(await readFile(from, 'utf8'), 'C')
  })

  it('改名后、applied 前崩溃：恢复补记完成', async () => {
    const from = await touch(dir, 'd.pdf', 'D')
    const to = join(dir, 'moved', 'd.pdf')
    const hooks: ExecutorHooks = {
      afterRename: async () => {
        throw new SimulatedCrash('afterRename')
      },
    }

    await assert.rejects(
      transaction(hooks).run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to }),
      SimulatedCrash,
    )

    // 模拟真实崩溃：文件已经在目标位置，但 applied 没写。
    assert.equal(await exists(from), false)
    assert.equal(await exists(to), true)

    const pending = journal.listPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.state, 'prepare')

    const report = await new RecoveryService(ops, journal).run()
    assert.equal(report.completed, 1)
    assert.equal(journal.latest(pending[0]!.executionItemId)?.state, 'committed')
  })
})

describe('跨卷 copy-verify-delete', () => {
  it('跨卷复制落位后源文件变化，保留两个版本并进入人工核对', async (t) => {
    const from = await touch(dir, 'changed.pdf', '原版')
    const workspace = await mkdtemp(join(process.cwd(), '.test-cross-'))
    t.after(() => cleanup(workspace))
    if (parse(from).root.toLowerCase() === parse(workspace).root.toLowerCase()) return t.skip('需要两个卷')
    const to = join(workspace, 'changed.pdf')
    const result = await transaction({ beforeDeleteSource: () => writeFile(from, '新版') })
      .run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to })
    assert.equal(result.errorCode, 'E_MOVE_STATE_UNKNOWN')
    assert.equal(journal.latest(result.executionItemId)?.state, 'unknown')
    assert.equal(await readFile(from, 'utf8'), '新版')
    assert.equal(await readFile(to, 'utf8'), '原版')
  })

  it('跨卷移动成功后源被删除，日志包含 deleteSource', async () => {
    // 源放系统临时目录（C:），目标放工作区（D:），以触发真实的跨卷分支。
    const sourceDir = await makeTempDir('folio-cross-src-')
    const workspace = await mkdtemp(join(process.cwd(), '.test-cross-'))
    try {
      const from = join(sourceDir, '报告.pdf')
      await touch(sourceDir, '报告.pdf', 'cross-volume')
      const to = join(workspace, 'out', '报告.pdf')

      if (parse(from).root.toLowerCase() === parse(to).root.toLowerCase()) {
        return // 同一卷时无法覆盖该分支，测试环境不满足即跳过
      }

      const result = await transaction().run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to })
      assert.equal(result.result, 'success')
      assert.equal(result.mode, 'copy')
      assert.equal(await exists(from), false)
      assert.equal(await readFile(to, 'utf8'), 'cross-volume')

      const ops0 = db
        .prepare('SELECT op FROM journal WHERE execution_item_id = ? ORDER BY seq')
        .all(result.executionItemId) as Array<{ op: string }>
      assert.ok(ops0.some((row) => row.op === 'deleteSource'))
      assert.equal(journal.latest(result.executionItemId)?.state, 'committed')
    } finally {
      await cleanup(sourceDir)
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('复制后崩溃：临时文件残留，恢复清理并回滚，源文件完好', async () => {
    const sourceDir = await makeTempDir('folio-cross-src2-')
    const workspace = await mkdtemp(join(process.cwd(), '.test-cross2-'))
    try {
      const from = join(sourceDir, '笔记.pdf')
      await touch(sourceDir, '笔记.pdf', 'notes')
      const to = join(workspace, 'out', '笔记.pdf')

      if (parse(from).root.toLowerCase() === parse(to).root.toLowerCase()) {
        return
      }

      const hooks: ExecutorHooks = {
        afterCopy: async () => {
          throw new SimulatedCrash('afterCopy')
        },
      }
      await assert.rejects(
        transaction(hooks).run({ taskId: 't1', proposalId: 'p1', fromPath: from, toPath: to }),
        SimulatedCrash,
      )

      const report = await new RecoveryService(ops, journal).run()
      assert.equal(report.rolledBack, 1)
      assert.equal(await readFile(from, 'utf8'), 'notes')
      assert.equal(await exists(to), false, '目标不应被创建')
    } finally {
      await cleanup(sourceDir)
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
