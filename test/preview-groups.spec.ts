import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

type Proposal = { topic: string | null; targetPath: string; status: string }
type Group = { label: string; children: Map<string, Group>; items: Proposal[]; pendingItems: Proposal[] }
const groupingScript = readFileSync(new URL('../src/renderer/preview-groups.js', import.meta.url), 'utf8')
const collect = runInNewContext(`${groupingScript}\ncollectPreviewGroups`) as
  (proposals: Proposal[], roots: string[], combineCategories?: boolean) => Map<string, Group>

test('FR-07：全部目录按同名分类汇总，来源标签与文件目标保持独立', () => {
  const roots = ['D:/甲', 'D:/乙']
  const files = roots.map((root) => ({ topic: '教学', targetPath: root + '/教学/教案/课程.txt', status: 'pending' }))
  const groups = collect(files, roots, true)
  assert.equal(groups.size, 1)
  const group = groups.values().next().value!
  assert.equal(group.label, '教学')
  assert.equal(group.pendingItems.length, 2)
  assert.equal(group.children.size, 2)
  assert.equal(collect(files, roots).size, 2)
})

test('D-05：预览目录树的一级目录涵盖根项与子目录项目', () => {
  const leaf = { topic: '学术科研', targetPath: 'D:\\预览\\学术科研\\实验报告\\实验汇总.pdf', status: 'pending' }
  const root = { topic: '学术科研', targetPath: 'D:\\预览\\学术科研\\学期汇总.pdf', status: 'pending' }
  const tree = collect([leaf, root], ['d:/预览'])
  assert.equal(tree.size, 1)
  const parent = tree.values().next().value!
  assert.equal(parent.label, 'd:\\预览\\学术科研')
  assert.equal(parent.children.size, 1)
  const child = parent.children.values().next().value!
  assert.equal(child.label, '实验报告')
  assert.equal(child.items[0], leaf)
  assert.equal(parent.items[0], root)
  assert.equal(parent.pendingItems.length, 2)
})

test('D-05：空主题与未归类主题共用一组并保留各自目标', () => {
  const missing = { topic: null, targetPath: 'D:\\甲\\未归类\\文件甲.txt', status: 'pending' }
  const unclassified = { topic: '未归类', targetPath: 'D:\\乙\\未归类\\文件乙.txt', status: 'confirmed' }
  const tree = collect([missing, unclassified], ['D:\\甲', 'D:\\乙'])
  assert.equal(tree.size, 1)
  const group = tree.values().next().value!
  assert.equal(group.label, '未归类（需复核）')
  assert.equal(group.children.size, 0)
  assert.equal(group.items[0], missing)
  assert.equal(group.items[1], unclassified)
  assert.equal(group.pendingItems.length, 1)
})
