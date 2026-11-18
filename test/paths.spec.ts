/** 路径判定：范围边界、排除项、校验顺序与错误码（ADR-003 §3、§7）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DomainError } from '../src/domain/errors.ts'
import {
  assertWritableTarget,
  emptyExclusions,
  foldPath,
  isWithin,
  matchesExclusion,
} from '../src/domain/paths.ts'
import { errorCode } from './assert-helpers.ts'
import { fakePolicy } from './helpers.ts'

const policy = fakePolicy()

describe('foldPath', () => {
  it('拒绝空路径与 NUL', () => {
    assert.throws(() => foldPath(''), DomainError)
    assert.throws(() => foldPath('   '), DomainError)
    assert.throws(() => foldPath('a\u0000b'), DomainError)
  })
})

describe('isWithin（PT-18 边界比较）', () => {
  const root = 'D:\\下载'

  it('子路径命中', () => {
    assert.equal(isWithin('D:\\下载\\报告.pdf', root), true)
    assert.equal(isWithin('D:\\下载', root), true)
  })

  it('同名前缀但不同目录不命中', () => {
    assert.equal(isWithin('D:\\下载2\\x.pdf', root), false)
    assert.equal(isWithin('D:\\下载备份\\x.pdf', root), false)
  })

  it('大小写折叠后比较', () => {
    assert.equal(isWithin('d:\\下载\\a.PDF', 'D:\\下载'), true)
  })
})

describe('matchesExclusion（BR-06）', () => {
  it('目录子树命中且不误伤同名前缀', () => {
    assert.equal(matchesExclusion('D:\\下载\\私密\\a.pdf', { ...emptyExclusions(), dirs: ['D:\\下载\\私密'] }), true)
    assert.equal(matchesExclusion('D:\\下载\\私密备份\\a.pdf', { ...emptyExclusions(), dirs: ['D:\\下载\\私密'] }), false)
  })

  it('关键词命中文件名', () => {
    assert.equal(matchesExclusion('D:\\下载\\证件照片.pdf', { ...emptyExclusions(), keywords: ['证件'] }), true)
  })

  it('后缀命中（带点与不带点均可）', () => {
    assert.equal(matchesExclusion('D:\\下载\\a.PDF', { ...emptyExclusions(), extensions: ['.pdf'] }), true)
    assert.equal(matchesExclusion('D:\\下载\\a.pdf', { ...emptyExclusions(), extensions: ['pdf'] }), true)
    assert.equal(matchesExclusion('D:\\下载\\a.txt', { ...emptyExclusions(), extensions: ['pdf'] }), false)
  })
})

describe('assertWritableTarget 校验顺序（ADR-003 D-4）', () => {
  const scopes = ['D:\\下载']
  const exclusions = { ...emptyExclusions(), dirs: ['D:\\下载\\私密'] }

  it('范围外 → E_PATH_OUT_OF_SCOPE', () => {
    assert.equal(
      errorCode(() => assertWritableTarget('D:\\下载2\\x.pdf', scopes, exclusions, policy)),
      'E_PATH_OUT_OF_SCOPE',
    )
  })

  it('命中排除项 → E_PATH_EXCLUDED', () => {
    assert.equal(
      errorCode(() => assertWritableTarget('D:\\下载\\私密\\x.pdf', scopes, exclusions, policy)),
      'E_PATH_EXCLUDED',
    )
  })

  it('保护优先于范围：即便在授权范围内，系统目录仍被拒', () => {
    const protectedPolicy = fakePolicy({ roots: [foldPath('D:\\下载\\系统')], failClosed: false })
    assert.equal(
      errorCode(() => assertWritableTarget('D:\\下载\\系统\\x.pdf', scopes, exclusions, protectedPolicy)),
      'E_PATH_PROTECTED',
    )
  })

  it('合法目标通过', () => {
    assert.doesNotThrow(() =>
      assertWritableTarget(join('D:\\下载', '课件', 'x.pdf'), scopes, exclusions, policy),
    )
  })
})
