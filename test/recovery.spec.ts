/**
 * 恢复算法：按 ADR-002 §5 的判定表逐条验证，重点是"物理层为准、不猜测"。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { Journal } from '../src/domain/journal.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { RecoveryService } from '../src/domain/recovery.ts'
import { cleanup, makeTempDir, touch } from './helpers.ts'

let dir: string
let db: Database
let journal: Journal
let ops: NodeFileOps
let recovery: RecoveryService

beforeEach(async () => {
  dir = await makeTempDir('folio-recovery-')
  db = openDatabase(join(dir, 'db.sqlite'))
  journal = new Journal(db)
  ops = new NodeFileOps()
  recovery = new RecoveryService(ops, journal)
})

afterEach(async () => {
  db.close()
  await cleanup(dir)
})

async function exists(path: string): Promise<boolean> {
  try {
    const info = await ops.statFile(path)
    return info !== null
  } catch {
    return false
  }
}

describe('rename 模式', () => {
  it('prepare 且源仍在：判定未执行，回滚', async () => {
    const from = await touch(dir, 'a.pdf', 'A')
    const to = join(dir, 'dst', 'a.pdf')
    const hash = await ops.hashFile(from)
    const entry = journal.append({
      executionItemId: 'r1', op: 'move', state: 'prepare', mode: 'rename', fromPath: from, toPath: to, contentHash: hash,
    })

    const report = await recovery.run()
    assert.equal(report.rolledBack, 1)
    assert.equal(journal.latest(entry.executionItemId)?.state, 'rolledBack')
    assert.equal(await readFile(from, 'utf8'), 'A')
  })

  it('prepare 但文件已在目标：补记完成（applied + committed）', async () => {
    const from = await touch(dir, 'b.pdf', 'B')
    const to = join(dir, 'dst', 'b.pdf')
    const hash = await ops.hashFile(from)
    journal.append({
      executionItemId: 'r2', op: 'move', state: 'prepare', mode: 'rename', fromPath: from, toPath: to, contentHash: hash,
    })
    // 模拟"改名已完成、applied 未写"的崩溃现场。
    await touch(dir, 'dst/placeholder.txt', '')
    await rename(from, to)

    const report = await recovery.run()
    assert.equal(report.completed, 1)
    const latest = journal.latest('r2')
    assert.equal(latest?.state, 'committed')
    const rows = db
      .prepare('SELECT state FROM journal WHERE execution_item_id = ? ORDER BY seq')
      .all('r2') as Array<{ state: string }>
    assert.deepEqual(rows.map((row) => row.state), ['prepare', 'applied', 'committed'])
  })

  it('applied 且目标哈希一致：补记完成', async () => {
    const from = await touch(dir, 'c.pdf', 'C')
    const to = join(dir, 'dst', 'c.pdf')
    const hash = await ops.hashFile(from)
    journal.append({ executionItemId: 'r3', op: 'move', state: 'prepare', mode: 'rename', fromPath: from, toPath: to, contentHash: hash })
    await touch(dir, 'dst/x.txt', '')
    await rename(from, to)
    journal.append({ executionItemId: 'r3', op: 'rename', state: 'applied', mode: 'rename', fromPath: from, toPath: to, contentHash: hash })

    await recovery.run()
    assert.equal(journal.latest('r3')?.state, 'committed')
  })

  it('源与目标都不存在：判 unknown，不创建任何文件', async () => {
    const from = join(dir, 'ghost.pdf')
    const to = join(dir, 'dst', 'ghost.pdf')
    journal.append({ executionItemId: 'r4', op: 'move', state: 'prepare', mode: 'rename', fromPath: from, toPath: to, contentHash: 'sha256:00' })

    const report = await recovery.run()
    assert.equal(report.unknown, 1)
    assert.equal(journal.latest('r4')?.state, 'unknown')
    assert.equal(await exists(from), false)
    assert.equal(await exists(to), false)
  })
})

describe('copy 模式', () => {
  it('prepare 且临时文件存在：删除临时文件并回滚', async () => {
    const from = await touch(dir, 'e.pdf', 'E')
    const to = join(dir, 'dst', 'e.pdf')
    const tmp = join(dir, 'dst', '.e.pdf.fm-tmp-0123456789abcdef')
    await touch(dir, 'dst/.e.pdf.fm-tmp-0123456789abcdef', 'E')
    const hash = await ops.hashFile(from)
    journal.append({
      executionItemId: 'c1', op: 'move', state: 'prepare', mode: 'copy', fromPath: from, toPath: to, tmpPath: tmp, contentHash: hash,
    })

    const report = await recovery.run()
    assert.equal(report.rolledBack, 1)
    assert.equal(await exists(tmp), false)
    assert.equal(await readFile(from, 'utf8'), 'E')
  })

  it('复制中断后源已被替换，保留可能唯一的原始临时副本', async () => {
    const from = await touch(dir, 'changed.pdf', '新版')
    const tmp = await touch(dir, 'dst/.changed.pdf.fm-tmp-0123456789abcdef', '原版')
    journal.append({
      executionItemId: 'changed', op: 'move', state: 'prepare', mode: 'copy',
      fromPath: from, toPath: join(dir, 'dst', 'changed.pdf'), tmpPath: tmp, contentHash: await ops.hashFile(tmp),
    })
    assert.equal((await recovery.run()).unknown, 1)
    assert.equal(await readFile(tmp, 'utf8'), '原版')
    assert.equal(await readFile(from, 'utf8'), '新版')
  })

  it('临时文件名不属于本应用：拒绝删除，标 unknown', async () => {
    const from = await touch(dir, 'f.pdf', 'F')
    const to = join(dir, 'dst', 'f.pdf')
    const foreignTmp = join(dir, 'dst', 'weird.tmp')
    await touch(dir, 'dst/weird.tmp', 'F')
    const hash = await ops.hashFile(from)
    journal.append({
      executionItemId: 'c2', op: 'move', state: 'prepare', mode: 'copy', fromPath: from, toPath: to, tmpPath: foreignTmp, contentHash: hash,
    })

    const report = await recovery.run()
    assert.equal(report.unknown, 1)
    assert.equal(await exists(foreignTmp), true)
  })

  it('applied 且源与目标都在：补删源文件并完成', async () => {
    const from = await touch(dir, 'g.pdf', 'G')
    const to = join(dir, 'dst', 'g.pdf')
    const hash = await ops.hashFile(from)
    journal.append({ executionItemId: 'c3', op: 'move', state: 'prepare', mode: 'copy', fromPath: from, toPath: to, contentHash: hash })
    await touch(dir, 'dst/g.pdf', 'G')
    journal.append({ executionItemId: 'c3', op: 'rename', state: 'applied', mode: 'copy', fromPath: from, toPath: to, contentHash: hash })

    const report = await recovery.run()
    assert.equal(report.completed, 1)
    assert.equal(await exists(from), false)
    assert.equal(await readFile(to, 'utf8'), 'G')
  })

  it('applied 但目标哈希不一致：标 unknown，源文件保留', async () => {
    const from = await touch(dir, 'h.pdf', 'H')
    const to = join(dir, 'dst', 'h.pdf')
    await touch(dir, 'dst/h.pdf', 'TAMPERED')
    const hash = await ops.hashFile(from)
    journal.append({ executionItemId: 'c4', op: 'move', state: 'prepare', mode: 'copy', fromPath: from, toPath: to, contentHash: hash })
    journal.append({ executionItemId: 'c4', op: 'rename', state: 'applied', mode: 'copy', fromPath: from, toPath: to, contentHash: hash })

    const report = await recovery.run()
    assert.equal(report.unknown, 1)
    assert.equal(await exists(from), true)
    assert.equal(await readFile(to, 'utf8'), 'TAMPERED')
  })
})

describe('已完成项的物理层巡检（DC-07）', () => {
  it('日志 committed 但源文件仍存在：报告异常，不改写终态', async () => {
    const from = await touch(dir, 'i.pdf', 'I')
    const to = join(dir, 'dst', 'i.pdf')
    const hash = await ops.hashFile(from)
    journal.append({ executionItemId: 'z1', op: 'move', state: 'prepare', mode: 'rename', fromPath: from, toPath: to, contentHash: hash })
    journal.append({ executionItemId: 'z1', op: 'rename', state: 'applied', mode: 'rename', fromPath: from, toPath: to, contentHash: hash })
    journal.append({ executionItemId: 'z1', op: 'rename', state: 'committed', mode: 'rename', fromPath: from, toPath: to, contentHash: hash })

    const report = await recovery.run()
    assert.equal(report.anomalies.length, 1)
    assert.match(report.anomalies[0]!.reason, /源文件仍存在/)
    assert.equal(journal.latest('z1')?.state, 'committed')
  })
})
