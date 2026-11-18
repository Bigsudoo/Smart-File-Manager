/** 建议分页（cursor）：10k 级任务的「加载更多」基础。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-page-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('listProposals 分页', () => {
  it('按 cursor 翻页且不重复、不遗漏', async () => {
    const root = await makeTempDir('folio-page-root-')
    try {
      for (let index = 0; index < 5; index += 1) {
        await touch(root, `实验${index}.txt`, '实验内容')
      }
      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
      await scanAndWait(service, task.id)

      const seen = new Set<string>()
      let cursor: string | undefined
      let pages = 0
      for (;;) {
        const page = service.listProposals(task.id, { limit: 2, ...(cursor ? { cursor } : {}) })
        pages += 1
        for (const item of page.items) seen.add(item.id)
        cursor = page.nextCursor ?? undefined
        if (!cursor) break
        assert.ok(pages < 10, '分页不应死循环')
      }
      assert.equal(pages, 3)
      assert.equal(seen.size, 5)
    } finally {
      await cleanup(root)
    }
  })

  it('非法 cursor 返回 E_INVALID_ARGUMENT', async () => {
    const root = await makeTempDir('folio-page-root-')
    try {
      const task = await service.createTask({ rangeRoots: [root] })
      assert.throws(() => service.listProposals(task.id, { cursor: 'NOT_A_CURSOR' }), {
        code: 'E_INVALID_ARGUMENT',
      })
    } finally {
      await cleanup(root)
    }
  })
})
