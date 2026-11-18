/** 文件系统错误映射：EPERM 不再冒充"同名"（2026-11-03 实机问题）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mapFsError } from '../src/domain/file-ops.ts'

describe('mapFsError', () => {
  it('EEXIST → E_NAME_CONFLICT', () => {
    const error = mapFsError({ code: 'EEXIST' }, 'a', 'b')
    assert.equal(error.code, 'E_NAME_CONFLICT')
  })

  it('EPERM → E_PERMISSION_DENIED，并给出路径与失败原因', () => {
    const error = mapFsError({ code: 'EPERM' }, 'a', 'b')
    assert.equal(error.code, 'E_PERMISSION_DENIED')
    assert.match(error.message, /系统拒绝写入/)
    assert.match(error.message, /EPERM/)
    assert.match(error.message, /b/)
  })

  it('EBUSY / EACCES → E_PERMISSION_DENIED', () => {
    assert.equal(mapFsError({ code: 'EBUSY' }, 'a', 'b').code, 'E_PERMISSION_DENIED')
    assert.equal(mapFsError({ code: 'EACCES' }, 'a', 'b').code, 'E_PERMISSION_DENIED')
  })

  it('ENOENT → E_TASK_STATE_INVALID，其余 → E_INTERNAL', () => {
    assert.equal(mapFsError({ code: 'ENOENT' }, 'a', 'b').code, 'E_TASK_STATE_INVALID')
    assert.equal(mapFsError({ code: 'EUNKNOWN' }, 'a', 'b').code, 'E_INTERNAL')
  })
})
