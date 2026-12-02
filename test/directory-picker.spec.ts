import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { formatDirectoryPick } from '../src/main/directory-picker.ts'

test('目录选择保持多选顺序和单选兼容字段，取消返回空数组', () => {
  const paths = ['D:\\z', 'D:\\A']
  assert.deepEqual(formatDirectoryPick(false, paths, true), { canceled: false, path: null, paths })
  assert.deepEqual(formatDirectoryPick(false, paths.slice(0, 1), false), {
    canceled: false, path: paths[0], paths: paths.slice(0, 1),
  })
  assert.deepEqual(formatDirectoryPick(true, paths, true), { canceled: true, path: null, paths: [] })
})

test('批量添加排除目录按 Windows 路径去重并保留首选次序（BR-06）', () => {
  const script = readFileSync(new URL('../src/renderer/directory-exclusions.js', import.meta.url), 'utf8')
  const append: (existing: string[], selected: string[]) => number =
    runInNewContext(`${script}\nappendExcludedDirectories`)
  const existing = ['D:\\old']
  assert.equal(append(existing, ['d:/OLD/', 'D:\\new', 'd:\\NEW', 'D:\\another']), 2)
  assert.deepEqual(existing, ['D:\\old', 'D:\\new', 'D:\\another'])
})
