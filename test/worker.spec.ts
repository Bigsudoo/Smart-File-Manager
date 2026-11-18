/** worker 哈希与主线程回退（NFR-P-10）。 */

import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { makeTempDir, touch } from './helpers.ts'

let dir = ''

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ''
})

describe('NodeFileOps.hashFile', () => {
  it('计算结果与主线程 sha256 一致（worker 或回退均可）', async () => {
    dir = await makeTempDir('folio-hash-')
    const file = join(dir, 'demo.bin')
    const content = 'hello worker '
    await touch(dir, 'demo.bin', content)

    const expected = createHash('sha256').update(content).digest('hex')
    const ops = new NodeFileOps()
    const actual = await ops.hashFile(file)
    assert.equal(actual, `sha256:${expected}`)
  })

  it('worker 不可用时回退主线程仍能算出结果', async () => {
    dir = await makeTempDir('folio-hash-')
    const file = join(dir, 'fallback.txt')
    await touch(dir, 'fallback.txt', 'fallback')
    process.env.FOLIOMIND_HASH_WORKER = '0'
    try {
      const ops = new NodeFileOps()
      const expected = createHash('sha256').update('fallback').digest('hex')
      const actual = await ops.hashFile(file)
      assert.equal(actual, `sha256:${expected}`)
    } finally {
      delete process.env.FOLIOMIND_HASH_WORKER
    }
  })
})
