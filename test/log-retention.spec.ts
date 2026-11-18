/** 通知策略与日志保留（FR-16 / FR-17）。 */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pruneOldLogs } from '../src/main/log-retention.ts'
import { shouldNotify } from '../src/main/notify-policy.ts'

let dir = ''

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ''
})

describe('shouldNotify', () => {
  it('只有 toast 才弹通知', () => {
    assert.equal(shouldNotify('toast'), true)
    assert.equal(shouldNotify('queueOnly'), false)
    assert.equal(shouldNotify('off'), false)
    assert.equal(shouldNotify('unknown'), false)
  })
})

describe('pruneOldLogs', () => {
  it('只删除超过保留期的 .log，保留当前日志与新日志', async () => {
    dir = await mkdtemp(join(tmpdir(), 'folio-logret-'))
    const oldLog = join(dir, 'old.log')
    const freshLog = join(dir, 'fresh.log')
    const current = join(dir, 'current.log')
    const other = join(dir, 'keep.txt')
    await writeFile(oldLog, 'old')
    await writeFile(freshLog, 'new')
    await writeFile(current, 'current')
    await writeFile(other, 'keep')
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    await utimes(oldLog, old, old)
    await utimes(current, old, old)

    const result = await pruneOldLogs(dir, 7, { keepPath: current })
    assert.deepEqual(result.removed, [oldLog])
    await assert.rejects(stat(oldLog), { code: 'ENOENT' })
    assert.equal((await stat(freshLog)).isFile(), true)
    assert.equal((await stat(current)).isFile(), true, '当前日志即使很旧也不能删')
    assert.equal((await stat(other)).isFile(), true, '.txt 不处理')
  })

  it('目录不存在时静默返回空结果', async () => {
    const result = await pruneOldLogs(join(tmpdir(), 'folio-not-exists-' + Date.now()), 7)
    assert.deepEqual(result.removed, [])
  })
})
