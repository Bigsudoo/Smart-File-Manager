import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseIntegrityLevel } from '../src/main/integrity.ts'

describe('parseIntegrityLevel', () => {
  it('识别 Low / Medium / High 完整性 SID', () => {
    assert.equal(parseIntegrityLevel('Mandatory Label\\Low Mandatory Level   S-1-16-4096'), 'low')
    assert.equal(parseIntegrityLevel('Mandatory Label\\Medium Mandatory Level S-1-16-8192'), 'medium')
    assert.equal(parseIntegrityLevel('Mandatory Label\\High Mandatory Level  S-1-16-12288'), 'high')
  })

  it('无法识别时返回 unknown', () => {
    assert.equal(parseIntegrityLevel('whoami 输出异常'), 'unknown')
  })
})
