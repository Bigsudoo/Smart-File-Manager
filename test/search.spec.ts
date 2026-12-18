/**
 * 查找与索引（FR-13、FR-14）：
 * - 为授权目录建索引、查询索引状态、清除索引；
 * - 索引范围检索（文件名 / 正文片段）与已整理记录检索；
 * - 路径失效标 stale；空查询与受保护目录的拒绝。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { OpenAIClient } from '../src/domain/model.ts'
import { TaskService } from '../src/domain/service.ts'
import type { SearchResponse } from '../src/domain/types.ts'
import { createDispatcher } from '../src/main/dispatch.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let root: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-search-work-')
  root = await makeTempDir('folio-search-root-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())

  await touch(root, '实验报告.pdf', 'binary-ish')
  await touch(root, '笔记.md', '路由配置与连通性测试通过')
  await touch(root, '课程表.csv', 'coursename,teacher\n计算机网络,张老师')
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(root)
})

describe('索引管理', () => {
  it('完整文件名命中排在正文命中之前', async () => {
    await touch(root, '路由配置.txt', '说明')
    await service.buildIndex({ roots: [root] })
    const result = await service.search({ query: '路由配置', scope: { type:'index', roots:[root] } })
    assert.deepEqual(result.items.map(item => item.name), ['路由配置.txt', '笔记.md'])
  })

  it('长期排除既阻止新索引读取，也清除已有索引中的命中项', async () => {
    await touch(root, 'restricted.txt', 'uniquesecrettext')
    await service.buildIndex({ roots: [root] })
    service.patchSettings({ exclusionRules: [{ type: 'keyword', value: 'restricted', enabled: true }] })
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM index_docs WHERE name='restricted.txt'").get()?.n, 0)
    await service.buildIndex({ roots: [root] })
    assert.deepEqual((await service.search({ query: 'uniquesecrettext', scope: { type: 'index' } })).items, [])
    assert.equal(service.listIndexes().items[0]?.documentCount, 3)
  })

  it('命中第 50,001 条及其后的索引记录', async () => {
    const insert = db.prepare(`INSERT INTO index_docs
      (id, root, path, name, file_type, size, mtime_ms, updated_at) VALUES (?, ?, ?, ?, 'document', 1, 1, ?)`)
    db.exec('BEGIN')
    for (let i = 0; i < 50_001; i++) {
      const name = i === 50_000 ? 'verydistinctfilename.txt' : `document-${i}.txt`
      insert.run(String(i), root, join(root, name), name, new Date().toISOString())
    }
    db.exec('COMMIT')
    const file = await touch(root, 'verydistinctfilename.txt', 'x')
    const result = await service.search({ query: 'verydistinctfilename', scope: { type: 'index', roots: [root] } })
    assert.deepEqual(result.items.map(({ path }) => path), [file])
  })

  it('建立索引后可查询状态，检索命中文件名与正文片段', async () => {
    const built = await service.buildIndex({ roots: [root] })
    assert.equal(built.items.length, 1)
    assert.equal(built.items[0]!.documentCount, 3)
    assert.equal(built.items[0]!.status, 'ready')

    const indexes = service.listIndexes()
    assert.equal(indexes.items.length, 1)
    assert.equal(indexes.items[0]!.roots[0], root)

    const byName = await service.search({ query: '实验', scope: { type: 'index', roots: [root] } })
    assert.equal(byName.items[0]?.name, '实验报告.pdf')
    assert.ok(byName.items[0]?.path.includes('实验报告.pdf'))
    assert.equal(byName.staleCount, 0)
    assert.match(byName.note, /索引/)

    const byContent = await service.search({ query: '路由配置', scope: { type: 'index', roots: [root] } })
    assert.equal(byContent.items[0]?.name, '笔记.md')
    assert.ok(byContent.items[0]?.snippet.includes('路由配置'))
  })

  it('外部修改后隐藏过期片段并禁止打开，重建后可正常检索', async () => {
    const scope = { type: 'index' as const, roots: [root] }
    await service.buildIndex({ roots: [root] })
    const query = { scope, query: '笔记' }
    const id = (await service.search(query)).items[0]!.fileId
    await touch(root, '笔记.md', '新版正文')
    await assert.rejects(service.searchResultPath(id, scope, true), { code: 'E_SOURCE_CHANGED' })
    const stale = (await service.search(query)).items[0]!
    assert.equal(stale.stale, true)
    assert.equal(stale.snippet, '')
    assert.deepEqual(stale.actions, [])
    await service.buildIndex({ roots: [root] })
    assert.equal((await service.search({ scope, query: '新版正文' })).items[0]?.stale, false)
  })

  it('扫描与索引均跳过 Office 锁文件，保留其他波浪号文件', async () => {
    await touch(root, '~$报告.DOCX', 'temporary')
    await touch(root, '~$说明.txt', 'normal')
    await service.buildIndex({ roots: [root] })
    const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
    await scanAndWait(service, task.id)
    for (const type of ['index', 'records'] as const) {
      const result = await service.search({ query: '~$', scope: { type } })
      assert.deepEqual(result.items.map(item => item.name), ['~$说明.txt'])
    }
  })

  it('索引文件被删除后检索结果标 stale', async () => {
    await service.buildIndex({ roots: [root] })
    await rm(join(root, '笔记.md'))
    const result = await service.search({ query: '路由配置', scope: { type: 'index', roots: [root] } })
    assert.equal(result.items[0]?.stale, true)
    assert.equal(result.staleCount, 1)
  })

  it('清除索引后该范围不可检索', async () => {
    await service.buildIndex({ roots: [root] })
    const indexId = service.listIndexes().items[0]!.indexId
    service.deleteIndex(indexId)
    assert.deepEqual(service.listIndexes().items, [])

    const result = await service.search({ query: '实验', scope: { type: 'index', roots: [root] } })
    assert.deepEqual(result.items, [])
    assert.match(result.note, /尚未建立索引/)
  })

  it('受保护目录拒绝建立索引（BR-05）', async () => {
    const guarded = new TaskService(db, fakePolicy({ roots: [root.toLowerCase().replace(/[\\/]+$/, '')] }))
    await assert.rejects(guarded.buildIndex({ roots: [root] }), { code: 'E_PATH_PROTECTED' })
  })

  it('未知索引返回 E_TASK_NOT_FOUND', () => {
    assert.throws(() => service.deleteIndex('missing'), { code: 'E_TASK_NOT_FOUND' })
  })

  it('打开和定位重新验证结果 ID、目录范围以及最新排除设置', async () => {
    await service.buildIndex({ roots: [root] })
    const scope = { type: 'index', roots: [root] } as const
    const query = await service.search({ query: '路由配置', scope: { type: 'index', roots: [root] } })
    const fileId = query.items[0]!.fileId
    const seen: string[] = []
    const invoke = createDispatcher(service, {
      pickDirectory: async () => ({ canceled: true, path: null }),
      saveTextFile: async () => ({ canceled: true, path: null }),
      notify: async () => ({ shown: false }),
      openSearchFile: async (path) => { seen.push(path); return { opened: true } },
      revealPath: async (path) => { seen.push(path); return { revealed: true } },
    })
    assert.equal((await invoke('POST /v1/search/open', { fileId, scope })).status, 200)
    assert.equal((await invoke('POST /v1/search/reveal', { fileId, scope: { type: 'index', roots: [workDir] } })).status, 404)
    service.patchSettings({ exclusionRules: [{ type: 'keyword', value: '笔记', enabled: true }] })
    assert.equal((await invoke('POST /v1/search/reveal', { fileId, scope })).status, 404)
    assert.deepEqual(seen, [join(root, '笔记.md')])
  })
})

describe('检索边界', () => {
  it('查找记录和已有索引跟随应用内移动、改名和撤销', async () => {
    const source = await touch(root, 'trackingmarker.txt', '正文不包含原文件名')
    await service.buildIndex({ roots: [root] })
    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    const proposal = service.listProposals(task.id).items.find(({ fileName }) => fileName === 'trackingmarker.txt')!
    const folder = join(root, '目标')
    service.patchProposals(task.id, [
      { op: 'setTarget', proposalIds: [proposal.id], targetPath: folder },
      { op: 'renameFile', proposalIds: [proposal.id], fileStem: '归档记录' },
      { op: 'confirm', proposalIds: [proposal.id] },
    ])
    const execution = await service.execute(task.id)
    assert.equal(execution.counts.success, 1)
    const destination = join(folder, '归档记录.txt')
    for (const type of ['records', 'index'] as const) {
      const result = await service.search({ query: '归档记录', scope: { type, roots: [root] } })
      assert.equal(result.items[0]?.path, destination)
      const original = await service.search({ query: 'trackingmarker', scope: { type, roots: [root] } })
      assert.equal(original.items[0]?.path, destination)
      assert.equal(result.items[0]?.stale, false)
    }
    await service.revert(task.id, { executionId: execution.executionId })
    for (const type of ['records', 'index'] as const) {
      const result = await service.search({ query: 'trackingmarker', scope: { type, roots: [root] } })
      assert.equal(result.items[0]?.path, source)
      assert.equal(result.items[0]?.stale, false)
    }
  })

  it('空查询返回 E_INVALID_ARGUMENT', async () => {
    await assert.rejects(service.search({ query: '  ', scope: { type: 'records' } }), {
      code: 'E_INVALID_ARGUMENT',
    })
  })

  it('已整理记录范围可检索扫描过的文件', async () => {
    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    const result = await service.search({
      query: '实验',
      scope: { type: 'records' },
      limit: 10,
    })
    assert.ok(result.items.length >= 1)
    assert.ok(result.items.some((item) => item.name === '实验报告.pdf'))
    assert.match(result.note, /已整理记录/)
  })
})

describe('智能查找（FR-13、BR-07、BR-08）', () => {
  const options = { strategy: 'localModel', scope: { type: 'index' } } as const
  const intent = { keywords: ['编译原理'], relatedTerms: ['编译技术'], fileType: null, extension: null, modified: null }

  function withModel(answer: string | Error) {
    const requests: Array<{ url: string; body: Record<string, unknown>; redirect?: string }> = []
    const local = new TaskService(db, fakePolicy(), undefined, undefined, undefined, (config) =>
      new OpenAIClient(config, async (url, init) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body)), redirect: init?.redirect })
        if (answer instanceof Error) throw answer
        return Response.json({ choices: [{ message: { content: answer } }] })
      }))
    local.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'local-test' })
    return { local, requests }
  }

  it('追问只向本机模型传递用户消息，检索工具返回真实路径并校验历史上限', async () => {
    await touch(root, '演出安排.pdf')
    await touch(root, '演出安排.md')
    await touch(root, '其他.pdf')
    await service.buildIndex({ roots: [root] })
    const { local, requests } = withModel(JSON.stringify({ ...intent, keywords: ['演出安排'], relatedTerms: [], extension: 'pdf' }))
    const history = ['帮我查找一份和演出安排有关的文件']
    const query = '只要 PDF'
    const result = await local.search({ ...options, history, query })
    assert.deepEqual(result.items.map(item => item.path), [join(root, '演出安排.pdf')])
    assert.ok(result.items[0]?.actions.includes('revealInFolder'))
    const messages = requests[0]?.body.messages as Array<{ content: string }>
    assert.deepEqual(JSON.parse(messages[1]!.content), { history, query })
    await assert.rejects(local.search({ ...options, history: Array(7).fill(query), query }), { code: 'E_INVALID_ARGUMENT' })
    assert.equal(requests.length, 1)
  })

  it('用模型提取主题和同义词，本地排序并展示实际命中证据', async () => {
    await touch(root, 'README.md', '关于这个文档的文件格式')
    await touch(root, '编译原理第一讲.pdf')
    await touch(root, '课堂笔记.md', '本节讨论编译原理中的语法树。')
    await touch(root, '编译技术.md', '从词法分析开始。')
    await service.buildIndex({ roots: [root] })
    const { local, requests } = withModel(JSON.stringify(intent))
    const query = '有一份关于编译原理的文档'
    const response = await createDispatcher(local)('POST /v1/search', { ...options, query })
    assert.equal(response.status, 200)
    const result = response.body as SearchResponse
    assert.deepEqual(result.items.map(({ name }) => name), ['编译原理第一讲.pdf', '课堂笔记.md', '编译技术.md'])
    assert.equal(result.items[0]?.snippet, '编译原理第一讲.pdf')
    assert.ok(result.items[1]?.snippet.includes('编译原理'))
    assert.match(result.note, /智能查找/)
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.url, 'http://127.0.0.1:11434/v1/chat/completions')
    assert.equal(requests[0]?.redirect, 'error')
    const messages = requests[0]?.body.messages as Array<{ role: string; content: string }>
    assert.deepEqual(JSON.parse(messages[1]!.content), { query })
    assert.doesNotMatch(JSON.stringify(requests), /README\.md|编译原理第一讲\.pdf|语法树/)
  })

  it('用文件扩展名和明确的修改年月筛选已整理记录，识别失效路径', async () => {
    await touch(root, '编译原理2026.pdf')
    await touch(root, '编译原理旧版.pdf')
    await touch(root, '编译原理.md')
    await utimes(join(root, '编译原理2026.pdf'), new Date(2026, 10, 5), new Date(2026, 10, 5))
    await utimes(join(root, '编译原理旧版.pdf'), new Date(2026, 9, 5), new Date(2026, 9, 5))
    await utimes(join(root, '编译原理.md'), new Date(2026, 10, 5), new Date(2026, 10, 5))
    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    await rm(join(root, '编译原理2026.pdf'))
    const { local } = withModel(JSON.stringify({ ...intent, extension: 'pdf', modified: '2026年11月' }))
    const result = await local.search({
      strategy: 'localModel', scope: { type: 'records' }, query: '2026年11月修改的编译原理 PDF',
    })
    assert.deepEqual(result.items.map(({ name }) => name), ['编译原理2026.pdf'])
    assert.equal(result.staleCount, 1)
  })

  it('模型离线、非法输出和臆造筛选条件时保留关键词结果', async () => {
    await service.buildIndex({ roots: [root] })
    const query = '路由配置'
    const expected = await service.search({ scope: options.scope, query })
    for (const answer of [
      new Error('连接失败'),
      JSON.stringify({ ...intent, matches: [{ path: '越权' }] }),
      JSON.stringify({ ...intent, extension: 'pdf' }),
      JSON.stringify({ ...intent, modified: '2026年11月' }),
    ]) {
      const { local } = withModel(answer)
      const result = await local.search({ ...options, query })
      assert.deepEqual(result.items, expected.items)
      assert.match(result.note, /切回关键词/)
    }
    service.patchModelConfig({ mode: 'rules' })
    const unconfigured = await service.search({ ...options, query })
    assert.deepEqual(unconfigured.items, expected.items)
    assert.match(unconfigured.note, /切回关键词/)
  })

  it('普通关键词搜索和未索引范围均不调用模型', async () => {
    const { local, requests } = withModel(JSON.stringify(intent))
    const empty = await local.search({ ...options, query: '编译原理' })
    assert.match(empty.note, /尚未建立索引/)
    await service.buildIndex({ roots: [root] })
    const result = await local.search({ scope: options.scope, query: '路由配置' })
    assert.equal(result.items[0]?.name, '笔记.md')
    assert.equal(requests.length, 0)
  })
})

describe('本地规则查找：追问、筛选与精度', () => {
  it('模型不可用时沿用上一条主题，并支持按扩展名继续筛选', async () => {
    await touch(root, '演出安排.pdf')
    await touch(root, '演出安排.md')
    await touch(root, '其他.pdf')
    await service.buildIndex({ roots: [root] })
    const scope = { type: 'index' as const, roots: [root] }
    const first = await service.search({ scope, query: '帮我找一份和演出安排有关的文件', strategy: 'localModel' })
    assert.deepEqual(first.items.map(({ name }) => name).sort(), ['演出安排.md', '演出安排.pdf'].sort())
    const second = await service.search({
      scope, query: '只看 PDF', strategy: 'localModel',
      history: ['帮我找一份和演出安排有关的文件'],
    })
    assert.deepEqual(second.items.map(({ name }) => name), ['演出安排.pdf'])
    assert.match(second.note, /结合上一条|本地规则/)
  })

  it('自然语言可提取修改时间与格式条件', async () => {
    await touch(root, '编译原理2026.pdf')
    await touch(root, '编译原理旧版.pdf')
    await touch(root, '编译原理.md')
    await utimes(join(root, '编译原理2026.pdf'), new Date(2026, 10, 5), new Date(2026, 10, 5))
    await utimes(join(root, '编译原理旧版.pdf'), new Date(2026, 9, 5), new Date(2026, 9, 5))
    await utimes(join(root, '编译原理.md'), new Date(2026, 10, 5), new Date(2026, 10, 5))
    await service.buildIndex({ roots: [root] })
    const result = await service.search({
      scope: { type: 'index', roots: [root] },
      query: '2026年11月修改的编译原理 PDF', strategy: 'localModel',
    })
    assert.deepEqual(result.items.map(({ name }) => name), ['编译原理2026.pdf'])
  })

  it('询问当前范围有什么文件时可列出文件，而不是返回空结果', async () => {
    await service.buildIndex({ roots: [root] })
    const result = await service.search({
      scope: { type: 'index', roots: [root] },
      query: '这里面有什么文件', strategy: 'localModel',
    })
    assert.ok(result.items.length >= 3)
    assert.ok(result.items.some(({ name }) => name === '实验报告.pdf'))
    assert.match(result.note, /本地规则|结合/)
  })

  it('关键词检索要求较高词项覆盖，完整词组命中排在部分命中之前', async () => {
    await touch(root, '演出安排.pdf')
    await touch(root, '演出计划.md', '这里写了一份活动安排')
    await service.buildIndex({ roots: [root] })
    const scope = { type: 'index' as const, roots: [root] }
    const result = await service.search({ scope, query: '帮我找演出安排', strategy: 'localModel' })
    assert.deepEqual(result.items.map(({ name }) => name), ['演出安排.pdf'])
    const keyword = await service.search({ scope, query: '演出安排' })
    assert.deepEqual(keyword.items.map(({ name }) => name), ['演出安排.pdf'])
  })
})
