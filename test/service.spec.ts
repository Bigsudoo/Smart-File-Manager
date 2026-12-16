/**
 * 任务服务端到端：授权 → 扫描 → 预览 → 修改建议。
 *
 * 重点验证 BR-01：确认前（包含扫描与预览修改）文件系统零变更，
 * 以及 BR-04/BR-06 的拒绝路径与错误码。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join, parse, resolve } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { Journal } from '../src/domain/journal.ts'
import { TaskService } from '../src/domain/service.ts'
import type { ProtectedPolicy } from '../src/domain/policy.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

let workDir: string
let scanRoot: string
let db: Database
let service: TaskService
let policy: ProtectedPolicy

beforeEach(async () => {
  workDir = await makeTempDir('folio-work-')
  scanRoot = await makeTempDir('folio-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
  policy = fakePolicy()
  service = new TaskService(db, policy)

  await touch(scanRoot, '实验三-实验报告.pdf', 'content-a')
  await touch(scanRoot, '课件1.pptx', 'content-b')
  await touch(scanRoot, '随便.txt', 'content-c')
  await touch(scanRoot, '私密/证件.pdf', 'secret')
  await touch(scanRoot, '项目/.git/config', 'git')
  await touch(scanRoot, '项目/main.py', 'print(1)')
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(scanRoot)
})

async function createTask(exclusions = {}) {
  return service.createTask({
    rangeRoots: [scanRoot],
    exclusions: { dirs: [join(scanRoot, '私密')], ...exclusions },
  })
}

async function scannedTask(): Promise<string> {
  const task = await createTask()
  const job = await scanAndWait(service, task.id)
  assert.equal(job.status, 'completed')
  return task.id
}

describe('createTask 授权校验', () => {
  it('拒绝卷根（PT-20）', async () => {
    const driveRoot = parse(scanRoot).root
    await assert.rejects(service.createTask({ rangeRoots: [driveRoot] }), { code: 'E_PATH_OUT_OF_SCOPE' })
  })

  it('拒绝受保护目录（PT-19）', async () => {
    const guarded = fakePolicy({ roots: [scanRoot.toLowerCase()], failClosed: false })
    const guardedService = new TaskService(db, guarded)
    await assert.rejects(guardedService.createTask({ rangeRoots: [scanRoot] }), { code: 'E_PATH_PROTECTED' })
  })

  it('拒绝空范围', async () => {
    await assert.rejects(service.createTask({ rangeRoots: [] }), { code: 'E_INVALID_ARGUMENT' })
  })

  it('P-09：用户主目录根被拒，但其子目录可显式授权', async () => {
    const child = join(scanRoot, '资料')
    await mkdir(child, { recursive: true })
    const guarded = fakePolicy({ exactRoots: [resolve(scanRoot).toLowerCase()] })
    const guardedService = new TaskService(db, guarded)

    await assert.rejects(guardedService.createTask({ rangeRoots: [scanRoot] }), { code: 'E_PATH_PROTECTED' })
    const task = await guardedService.createTask({ rangeRoots: [child] })
    assert.equal(task.status, 'authorized')
  })
})

describe('scan', () => {
  it('跳过排除目录、项目根与非文档类型', async () => {
    const task = await createTask()
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.stats.succeeded, 3)
    assert.ok(job.stats.skipped > 0, '应有按类型/排除/保护跳过的计数')

    const names = service.listProposals(task.id).items.map((item) => item.fileName).sort()
    assert.deepEqual(names, ['实验三-实验报告.pdf', '随便.txt', '课件1.pptx'].sort())
    assert.ok(!names.some((name) => name.includes('证件')))
    assert.ok(!names.some((name) => name.includes('main.py')))
  })

  it('FR-06：文件名明确但正文解析失败时保留候选目录并标为需复核', async () => {
    const taskId = await scannedTask()
    const items = service.listProposals(taskId).items
    const byName = new Map(items.map((item) => [item.fileName, item]))
    assert.equal(byName.get('实验三-实验报告.pdf')?.confidenceTier, 'low')
    assert.equal(byName.get('课件1.pptx')?.confidenceTier, 'low')
    assert.match(byName.get('课件1.pptx')!.reason, /正文不可用/)
    assert.ok(byName.get('实验三-实验报告.pdf')?.targetPath.includes('实验报告'))
    assert.equal(byName.get('随便.txt')?.confidenceTier, 'low')
    assert.ok(byName.get('随便.txt')?.targetPath.includes('未归类'))
  })

  it('重复扫描被拒绝，避免建议重复累积', async () => {
    const taskId = await scannedTask()
    assert.throws(() => service.startScan(taskId), { code: 'E_TASK_STATE_INVALID' })
  })

  it('统计与计数一致', async () => {
    const taskId = await scannedTask()
    const page = service.listProposals(taskId)
    assert.equal(page.counts.total, 3)
    assert.equal(page.counts.pending, 3)
    assert.equal(page.counts.needReview, 3)
  })
})

describe('BR-01：预览阶段不写物理层', () => {
  it('扫描与修改建议前后文件系统完全不变，日志为空', async () => {
    const before = await snapshotTree(scanRoot)

    const task = await createTask()
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')

    const afterScan = await snapshotTree(scanRoot)
    assert.deepEqual(afterScan, before)

    const first = service.listProposals(task.id).items[0]!
    const target = join(scanRoot, '课件')
    const result = service.patchProposals(task.id, [
      { op: 'setTarget', proposalIds: [first.id], targetPath: target },
      { op: 'confirm', proposalIds: [first.id] },
    ])
    assert.equal(result.applied, 2)
    assert.deepEqual(result.rejected, [])

    const afterPatch = await snapshotTree(scanRoot)
    assert.deepEqual(afterPatch, before)

    // 事务日志只记录物理层操作；本切片没有执行，因此必须为空（DC-03）。
    assert.equal(new Journal(db).countAll(), 0)

    const updated = service.listProposals(task.id).items.find((item) => item.id === first.id)!
    assert.equal(updated.status, 'confirmed')
    assert.equal(updated.targetPath, join(target, first.fileName))
    assert.equal(updated.topic, '课件')
    assert.equal(updated.reason, '目标目录由用户指定')
  })
})

describe('patchProposals 校验', () => {
  it('范围外目标被拒（PT-11）', async () => {
    const taskId = await scannedTask()
    const first = service.listProposals(taskId).items[0]!
    const result = service.patchProposals(taskId, [
      { op: 'setTarget', proposalIds: [first.id], targetPath: join(workDir, '越界') },
    ])
    assert.equal(result.applied, 0)
    assert.equal(result.rejected[0]?.code, 'E_PATH_OUT_OF_SCOPE')
  })

  it('排除目录作为目标被拒（BR-06）', async () => {
    const taskId = await scannedTask()
    const first = service.listProposals(taskId).items[0]!
    const result = service.patchProposals(taskId, [
      { op: 'setTarget', proposalIds: [first.id], targetPath: join(scanRoot, '私密', '子目录') },
    ])
    assert.equal(result.rejected[0]?.code, 'E_PATH_EXCLUDED')
  })

  it('智能重命名返回 E_FEATURE_DISABLED（C-05）', async () => {
    const taskId = await scannedTask()
    const first = service.listProposals(taskId).items[0]!
    const result = service.patchProposals(taskId, [
      { op: 'rename', proposalIds: [first.id], template: '{主题}_{用途}' },
    ])
    assert.equal(result.rejected[0]?.code, 'E_FEATURE_DISABLED')
  })

  it('已排除的建议不能被确认', async () => {
    const taskId = await scannedTask()
    const first = service.listProposals(taskId).items[0]!
    service.patchProposals(taskId, [{ op: 'exclude', proposalIds: [first.id] }])
    const result = service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [first.id] }])
    assert.equal(result.rejected[0]?.code, 'E_TASK_STATE_INVALID')
  })

  it('不存在的建议返回 E_INVALID_ARGUMENT', async () => {
    const taskId = await scannedTask()
    const result = service.patchProposals(taskId, [{ op: 'confirm', proposalIds: ['not-exists'] }])
    assert.equal(result.rejected[0]?.code, 'E_INVALID_ARGUMENT')
  })
})

describe('执行（FR-09 / FR-10）', () => {
  it('只移动已确认的建议，任务保留待确认项，日志落 committed', async () => {
    const taskId = await scannedTask()
    const items = service.listProposals(taskId).items
    const confirmed = items.find((item) => item.fileName === '实验三-实验报告.pdf')!
    const untouched = items.find((item) => item.fileName === '随便.txt')!

    service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [confirmed.id] }])
    const report = await service.execute(taskId)

    assert.equal(report.status, 'completed')
    assert.equal(report.counts.success, 1)
    assert.equal(report.counts.failed, 0)

    const item = report.items[0]!
    assert.equal(typeof item.id, 'string')
    assert.equal(item.proposalId, confirmed.id)
    assert.equal(item.fromPath, join(scanRoot, '实验三-实验报告.pdf'))
    assert.equal(item.toPath, join(scanRoot, '学术科研', '实验报告', '实验三-实验报告.pdf'))

    const after = await snapshotTree(scanRoot)
    assert.equal(Object.keys(after).includes(join(scanRoot, '实验三-实验报告.pdf')), false, '源文件应已移走')
    assert.equal(
      Object.keys(after).includes(join(scanRoot, '学术科研', '实验报告', '实验三-实验报告.pdf')),
      true,
      '目标位置应存在文件',
    )
    assert.equal(Object.keys(after).includes(join(scanRoot, '随便.txt')), true, '未确认的文件不应被移动')

    assert.equal(service.getTask(taskId).status, 'ready')
    assert.equal(new Journal(db).listCommitted().length, 1)

    const stillPending = service.listProposals(taskId).items.find((item) => item.id === untouched.id)!
    assert.equal(stillPending.status, 'pending')
  })

  it('没有已确认建议时拒绝执行', async () => {
    const taskId = await scannedTask()
    await assert.rejects(service.execute(taskId), { code: 'E_INVALID_ARGUMENT' })
  })

  it('执行中再次执行返回 E_TASK_BUSY（BR-10）', async () => {
    const taskId = await scannedTask()
    const first = service.listProposals(taskId).items[0]!
    service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [first.id] }])
    const pending = service.execute(taskId)
    await assert.rejects(service.execute(taskId), { code: 'E_TASK_BUSY' })
    await pending
  })
})

describe('任务状态与边界', () => {
  it('不存在的任务返回 E_TASK_NOT_FOUND', () => {
    assert.throws(() => service.getTask('nope'), { code: 'E_TASK_NOT_FOUND' })
  })

  it('执行与撤销均已接入', () => {
    assert.match(service.getPendingScopeNote(), /撤销/)
    assert.equal(typeof service.execute, 'function')
    assert.equal(typeof service.revert, 'function')
  })
})
