/** 保护策略：fail-closed、硬保护判定、项目根探测（ADR-003 §4）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildProtectedPolicy, detectProjectRoot, isHardProtected } from '../src/domain/policy.ts'
import { cleanup, makeTempDir } from './helpers.ts'

describe('buildProtectedPolicy', () => {
  it('环境变量齐全时不 fail-closed，并收录系统目录', () => {
    const policy = buildProtectedPolicy({
      env: {
        SystemRoot: 'C:\\Windows',
        ProgramFiles: 'C:\\Program Files',
        ProgramData: 'C:\\ProgramData',
        USERPROFILE: 'C:\\Users\\me',
      },
      includeDriveRoots: false,
    })
    assert.equal(policy.failClosed, false)
    assert.ok(policy.roots.includes('c:\\windows'))
    assert.ok(policy.roots.includes('c:\\users\\me\\appdata'))
  })

  it('缺失环境变量时 fail-closed（ADR-003 D-5）', () => {
    const policy = buildProtectedPolicy({ env: { SystemRoot: 'C:\\Windows' }, includeDriveRoots: false })
    assert.equal(policy.failClosed, true)
    assert.ok(policy.missingEnv.length > 0)
    assert.equal(isHardProtected('D:\\任意目录', policy), true)
  })
})

describe('isHardProtected', () => {
  const policy = buildProtectedPolicy({
    env: {
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      ProgramData: 'C:\\ProgramData',
      USERPROFILE: 'C:\\Users\\me',
    },
    includeDriveRoots: false,
  })

  it('系统目录与其子目录命中', () => {
    assert.equal(isHardProtected('C:\\Windows\\System32\\drivers', policy), true)
    assert.equal(isHardProtected('C:\\Users\\me\\AppData\\Local\\x', policy), true)
  })

  it('P-09：只保护用户主目录根本身，子目录允许显式授权', () => {
    assert.equal(isHardProtected('C:\\Users\\me', policy), true)
    assert.equal(isHardProtected('C:\\Users\\me\\Documents\\x', policy), false)
    assert.equal(isHardProtected('C:\\Users\\me\\Desktop\\报告.pdf', policy), false)
  })

  it('P-05：卷根本身被拒，但卷内子目录允许（ADR-003 PT-11）', () => {
    const withDrives = buildProtectedPolicy({
      env: {
        SystemRoot: 'C:\\Windows',
        ProgramFiles: 'C:\\Program Files',
        ProgramData: 'C:\\ProgramData',
        USERPROFILE: 'C:\\Users\\me',
      },
      includeDriveRoots: true,
      listDriveRoots: () => ['D:\\'],
    })
    assert.equal(isHardProtected('D:\\', withDrives), true)
    assert.equal(isHardProtected('D:\\下载\\x', withDrives), false)
    assert.equal(isHardProtected('C:\\Users\\me\\Desktop', withDrives), false)
  })

  it('同名前缀不误伤', () => {
    assert.equal(isHardProtected('C:\\WindowsBackup\\x', policy), false)
    assert.equal(isHardProtected('C:\\Users\\melody\\x', policy), false)
  })
})

describe('detectProjectRoot', () => {
  it('识别 .git 目录并给出依据', async () => {
    const dir = await makeTempDir('folio-proj-')
    try {
      await mkdir(join(dir, '.git'), { recursive: true })
      const result = detectProjectRoot(dir)
      assert.equal(result.isProjectRoot, true)
      assert.equal(result.marker, '.git')
    } finally {
      await cleanup(dir)
    }
  })

  it('识别 package.json', async () => {
    const dir = await makeTempDir('folio-proj-')
    try {
      await writeFile(join(dir, 'package.json'), '{}', 'utf8')
      assert.equal(detectProjectRoot(dir).isProjectRoot, true)
    } finally {
      await cleanup(dir)
    }
  })

  it('普通目录不误判', async () => {
    const dir = await makeTempDir('folio-plain-')
    try {
      await writeFile(join(dir, 'a.pdf'), 'x', 'utf8')
      assert.equal(detectProjectRoot(dir).isProjectRoot, false)
    } finally {
      await cleanup(dir)
    }
  })

  it('stopAt 阻止上溯到授权根之外', async () => {
    const outer = await makeTempDir('folio-outer-')
    try {
      await mkdir(join(outer, '.git'), { recursive: true })
      const inner = join(outer, 'notes')
      await mkdir(inner, { recursive: true })
      assert.equal(detectProjectRoot(inner).isProjectRoot, true)
      assert.equal(detectProjectRoot(inner, { stopAt: inner }).isProjectRoot, false)
    } finally {
      await cleanup(outer)
    }
  })
})
