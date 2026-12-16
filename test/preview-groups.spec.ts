import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

type Proposal = { topic: string | null; targetPath: string; status: string }
type Group = { label: string; children: Map<string, Group>; items: Proposal[]; pendingItems: Proposal[] }
const groupingScript = readFileSync(new URL('../src/renderer/preview-groups.js', import.meta.url), 'utf8')
const resultScript = readFileSync(new URL('../src/renderer/result-navigation.js', import.meta.url), 'utf8')
const resultTree = runInNewContext(groupingScript + '\n' + resultScript + '\nbuildResultTree')

test('FR-10：结果按真实所在目录分组，失败和撤销均回到原位置', () => {
  const items = ['success', 'failed', 'reverted'].map(result => ({
    result, fromPath: 'D:/甲/待办/原件.txt', toPath: 'D:/乙/文书档案/会议纪要/新名.txt',
  }))
  const tree = resultTree(items, ['D:/甲', 'D:/乙'])
  assert.equal(tree.children.length, 2)
  assert.equal(tree.locations.get(items[0]).label, '会议纪要')
  assert.equal(tree.locations.get(items[0]).parent.label, '文书档案')
  assert.equal(tree.locations.get(items[1]).files.length, 2)
  assert.equal(tree.locations.get(items[2]).label, '待办')
})

test('FR-10：不同目录下同名分类独立计数，分类包含子目录的结果', () => {
  const files = ['甲/教学/一.txt', '乙/教学/二.txt', '甲/教学/教案/三.txt'].map(path => ({
    result: 'success', toPath: 'D:/' + path,
  }))
  const tree = resultTree(files, ['D:/甲', 'D:/乙'])
  assert.equal(tree.children.length, 2)
  assert.equal(tree.children[0].files.length, 2)
  assert.equal(tree.children[1].files.length, 1)
  assert.equal(tree.locations.get(files[2]).parent, tree.children[0])
  const entries = runInNewContext(resultScript + '\nresultEntries')
  const [directory, direct] = entries(tree.children[0])
  assert.equal(directory.directory.label, '教案')
  assert.equal(direct, files[0])
  assert.equal(entries(directory.directory)[0], files[2])
  assert.equal(entries(tree).length, 2)
})

const collect = runInNewContext(`${groupingScript}\ncollectPreviewGroups`) as
  (proposals: Proposal[], roots: string[]) => Map<string, Group>

test('FR-07：筛选计数随分类、子目录和搜索变化，需复核与状态可重叠', () => {
  const { previewFolderItems, matchesPreviewFilter } = runInNewContext(
    groupingScript + '\n({ previewFolderItems, matchesPreviewFilter })')
  const files = [
    { targetPath: 'D:/甲/文档/a.txt', status: 'confirmed', confidenceTier: 'high' },
    { targetPath: 'D:/甲/文档/课程/b.txt', status: 'pending', confidenceTier: 'low' },
    { targetPath: 'D:/甲/图片/c.png', status: 'conflict', confidenceTier: 'high' },
  ].map(item => ({ ...item, topic: '资料' }))
  const [docs, images] = collect(files, ['D:/甲']).values()
  function counts(folder?: Group, ranked = files) {
    const items = previewFolderItems(folder, ranked, ranked !== files)
    return ['pending', 'confirmed', 'conflict', 'review'].map(filter =>
      items.filter((item: Proposal) => matchesPreviewFilter(item, filter)).length)
  }
  assert.deepEqual(counts(), [1, 1, 1, 1])
  assert.deepEqual(counts(docs), [1, 1, 0, 1])
  assert.deepEqual(counts(docs!.children.values().next().value), [1, 0, 0, 1])
  assert.deepEqual(counts(images), [0, 0, 1, 0])
  assert.deepEqual(counts(docs, files.slice(2)), [0, 0, 0, 0])
})

test('FR-07：不同来源的同名分类按目录保持独立', () => {
  const roots = ['D:/甲', 'D:/乙']
  const files = roots.map((root) => ({ topic: '教学', targetPath: root + '/教学/教案/课程.txt', status: 'pending' }))
  const groups = [...collect(files, roots).values()]
  assert.equal(groups.length, 2)
  assert.equal(groups[0]!.pendingItems[0], files[0])
  assert.equal(groups[1]!.pendingItems[0], files[1])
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

test('FR-07、FR-10：目录列仅省略共同授权根，跨目录保留来源', () => {
  const dirs = runInNewContext(groupingScript + '\nmovementDirectories')
  const roots = ['D:/示例', 'E:/样本']
  assert.deepEqual([...dirs('D:/示例/甲.pdf', 'd:/示例/教学/课件/乙.pdf', roots)], ['根目录', '教学 › 课件'])
  assert.deepEqual([...dirs('D:/示例/甲.pdf', 'E:/样本/甲.pdf', roots)], ['D: › 示例', 'E: › 样本'])
  assert.deepEqual([...dirs('D:/示例/甲.pdf', 'D:/示例副本/甲.pdf', roots)], ['D: › 示例', 'D: › 示例副本'])
})
