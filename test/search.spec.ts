/**
 * 查找与索引（FR-13、FR-14）：
 * - 为授权目录建索引、查询索引状态、清除索引；
 * - 索引范围检索（文件名 / 正文片段）与已整理记录检索；
 * - 路径失效标 stale；空查询与受保护目录的拒绝。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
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
})

describe('检索边界', () => {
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
