import assert from 'node:assert/strict'
import { dirname, join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { deriveCategoryRoots } from '../src/domain/category-roots.ts'
import { openDatabase } from '../src/domain/db.ts'
import { emptyExclusions } from '../src/domain/paths.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

test('增量扫描跳过已分类目录，继续使用原目录，且历史建议保留（FR-05、BR-06）', async () => {
  const root = await makeTempDir('folio-incremental-')
  const db = openDatabase(':memory:')
  try {
    const service = new TaskService(db, fakePolicy())
    await touch(root, '实验一-实验报告.txt')
    const first = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, first.id)).status, 'completed')
    const [original] = service.listProposals(first.id).items
    assert.ok(original)
    service.patchProposals(first.id, [{ op: 'confirm', proposalIds: [original.id] }])
    const executed = await service.execute(first.id)
    assert.equal(executed.status, 'completed')
    const history = service.listProposals(first.id).items
    const category = join(root, relative(root, original.targetPath).split(sep)[0]!)
    assert.deepEqual(deriveCategoryRoots(db, [root]), [category])
    assert.deepEqual(deriveCategoryRoots(db, [root], { ...emptyExclusions(), dirs: [category] }), [])

    await touch(root, '实验二-实验报告.txt')
    const second = await service.createTask({ rangeRoots: [root] })
    const scan = await scanAndWait(service, second.id)
    assert.equal(scan.status, 'completed')
    assert.equal(scan.stats.succeeded, 1)
    assert.match(scan.degradation ?? '', /已跳过 1 个已分类目录/)
    const proposals = service.listProposals(second.id).items
    assert.deepEqual(proposals.map((item) => item.fileName), ['实验二-实验报告.txt'])
    assert.equal(dirname(proposals[0]!.targetPath), dirname(original.targetPath))
    const patched = service.patchProposals(second.id, [{ op: 'confirm', proposalIds: [proposals[0]!.id] }])
    assert.equal(patched.applied, 1)
    assert.equal((await service.execute(second.id)).status, 'completed')
    assert.deepEqual(service.listProposals(first.id).items, history)

    for (const task of [second, first]) {
      const batches = service.listExecutions(task.id).items
      assert.equal((await service.revert(task.id, { executionId: batches[0]!.executionId })).result, 'completed')
    }
    assert.deepEqual(deriveCategoryRoots(db, [root]), [])
  } finally {
    db.close()
    await cleanup(root)
  }
})
