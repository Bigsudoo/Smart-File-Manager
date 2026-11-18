/** FR-15：变更清单导出（CSV / JSONL）。 */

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
  workDir = await makeTempDir('folio-export-work-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('exportChangeList', () => {
  it('CSV 带 BOM、表头与转义的行，撤销后标注状态', async () => {
    const root = await makeTempDir('folio-export-root-')
    try {
      await touch(root, '实验报告,1.pdf', 'content')
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
      const report = await service.execute(task.id)

      const csv = service.exportChangeList(task.id, 'csv')
      assert.equal(csv.rowCount, 1)
      assert.ok(csv.fileName.endsWith('.csv'))
      assert.ok(csv.content.startsWith('\ufeff'))
      const text = csv.content.replace(/^\ufeff/, '')
      assert.match(text, /批次,执行时间,文件名,原路径,目标路径,结果,错误码,说明,撤销状态/)
      assert.match(text, /"实验报告,1\.pdf"/, '含逗号的单元格必须加引号')
      assert.match(text, /成功/)
      assert.match(text, /未撤销/)

      await service.revert(task.id, { executionId: report.executionId })
      const after = service.exportChangeList(task.id, 'csv')
      assert.match(after.content, /已撤销（completed）/)
    } finally {
      await cleanup(root)
    }
  })

  it('JSONL 每行一个合法 JSON 对象', async () => {
    const root = await makeTempDir('folio-export-root-')
    try {
      await touch(root, '课件1.pptx', 'content')
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const proposals = service.listProposals(task.id).items
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
      await service.execute(task.id)

      const jsonl = service.exportChangeList(task.id, 'jsonl')
      assert.ok(jsonl.fileName.endsWith('.jsonl'))
      const lines = jsonl.content.trim().split('\n')
      assert.equal(lines.length, 1)
      const row = JSON.parse(lines[0]!) as { fileName: string; result: string }
      assert.equal(row.fileName, '课件1.pptx')
      assert.equal(row.result, '成功')
    } finally {
      await cleanup(root)
    }
  })

  it('未知任务返回 E_TASK_NOT_FOUND', () => {
    assert.throws(() => service.exportChangeList('missing'), { code: 'E_TASK_NOT_FOUND' })
  })
})
