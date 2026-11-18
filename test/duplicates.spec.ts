/** P1 重复检测：只出建议，不删除/移动/合并（BR-03）。 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-dupes-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('detectDuplicates', () => {
  it('同大小且内容相同才归为一组，只报告不处理', async () => {
    const root = await makeTempDir('folio-dupes-root-')
    try {
      await touch(root, 'a.txt', 'same')
      await touch(root, 'b.txt', 'same')
      await touch(root, 'c.txt', 'diff')
      await touch(root, 'd.txt', 'different-size')

      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
      await scanAndWait(service, task.id)
      const page = await service.detectDuplicates(task.id)

      assert.equal(page.groups.length, 1)
      const group = page.groups[0]!
      assert.equal(group.size, 4)
      assert.equal(group.files.length, 2)
      assert.deepEqual(
        group.files.map((file) => file.name).sort(),
        ['a.txt', 'b.txt'],
      )
      assert.equal(group.totalBytes, 8)
      assert.match(group.hash, /^sha256:/)
      assert.match(page.note, /不会自动删除或合并/)

      // 检测是只读的：文件仍然存在，没有被移动或删除。
      assert.equal((await stat(join(root, 'a.txt'))).isFile(), true)
      assert.equal((await stat(join(root, 'b.txt'))).isFile(), true)
    } finally {
      await cleanup(root)
    }
  })

  it('没有重复时返回空组', async () => {
    const root = await makeTempDir('folio-dupes-root-')
    try {
      await touch(root, 'only.txt', 'only')
      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
      await scanAndWait(service, task.id)
      const page = await service.detectDuplicates(task.id)
      assert.deepEqual(page.groups, [])
      assert.equal(page.hashedFiles, 0)
    } finally {
      await cleanup(root)
    }
  })

  it('未知任务返回 E_TASK_NOT_FOUND', async () => {
    await assert.rejects(service.detectDuplicates('missing-task'), { code: 'E_TASK_NOT_FOUND' })
  })
})
