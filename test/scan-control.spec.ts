/**
 * 扫描控制（FR-19）：暂停 / 继续 / 取消，以及取消后丢弃部分结果。
 *
 * 覆盖两层：
 * - ScanControl 单元语义（检查点挂起、唤醒、取消抛错）；
 * - TaskService 的作业状态机（E_TASK_BUSY / E_TASK_STATE_INVALID / 取消清理）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { ScanAbortError, ScanControl } from '../src/domain/scan.ts'
import { TaskService } from '../src/domain/service.ts'
import type { ScanJob } from '../src/domain/types.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

const tick = (ms = 10): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('ScanControl', () => {
  it('暂停时 checkpoint 挂起，继续后放行', async () => {
    const control = new ScanControl()
    control.pause()
    let released = false
    const waiting = control.checkpoint().then(() => {
      released = true
    })
    await tick()
    assert.equal(released, false, '暂停期间不应继续')
    control.resume()
    await waiting
    assert.equal(released, true)
  })

  it('取消后 checkpoint 抛 ScanAbortError', async () => {
    const control = new ScanControl()
    control.cancel()
    await assert.rejects(control.checkpoint(), ScanAbortError)
  })

  it('暂停中取消会唤醒等待者并抛错', async () => {
    const control = new ScanControl()
    control.pause()
    const waiting = control.checkpoint()
    await tick()
    control.cancel()
    await assert.rejects(waiting, ScanAbortError)
  })
})

describe('扫描作业状态机', () => {
  let workDir: string
  let scanRoot: string
  let db: Database
  let service: TaskService

  beforeEach(async () => {
    workDir = await makeTempDir('folio-scanctrl-work-')
    scanRoot = await makeTempDir('folio-scanctrl-scan-')
    db = openDatabase(join(workDir, 'folio.db'))
    service = new TaskService(db, fakePolicy())
    for (let i = 0; i < 6; i += 1) {
      await touch(scanRoot, `笔记-${i}.pdf`, `content-${i}`)
    }
  })

  afterEach(async () => {
    db.close()
    await cleanup(workDir)
    await cleanup(scanRoot)
  })

  async function waitJob(taskId: string, timeoutMs = 15_000): Promise<ScanJob> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const job = service.getScanJob(taskId)
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') return job
      await tick(5)
    }
    throw new Error('扫描作业超时')
  }

  it('暂停后扫描停在检查点，继续后完成', async () => {
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const started = service.startScan(task.id)
    assert.equal(started.status, 'running')

    const paused = service.pauseScan(task.id)
    assert.equal(paused.status, 'paused')
    await tick(30)
    assert.equal(service.getScanJob(task.id).status, 'paused')
    assert.equal(service.listProposals(task.id).counts.total, 0, '暂停期间不应落建议')

    service.resumeScan(task.id)
    const job = await waitJob(task.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.stats.succeeded, 6)
    assert.equal(service.listProposals(task.id).counts.total, 6)
    assert.equal(service.getTask(task.id).status, 'ready')
  })

  it('取消后作业终态为 cancelled，已生成的数据被丢弃，任务转 cancelled', async () => {
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    service.startScan(task.id)
    const cancelling = service.cancelScan(task.id)
    assert.equal(cancelling.status, 'cancelling')

    const job = await waitJob(task.id)
    assert.equal(job.status, 'cancelled')
    assert.equal(service.getTask(task.id).status, 'cancelled')
    assert.equal(service.listProposals(task.id).counts.total, 0)

    const files = db.prepare('SELECT COUNT(*) AS total FROM files WHERE task_id = ?').get(task.id) as {
      total: number
    }
    assert.equal(files.total, 0, '取消时必须丢弃文件快照（FR-19）')
  })

  it('终态后不能再暂停 / 继续 / 取消', async () => {
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    await scanAndWait(service, task.id)
    assert.throws(() => service.pauseScan(task.id), { code: 'E_TASK_STATE_INVALID' })
    assert.throws(() => service.resumeScan(task.id), { code: 'E_TASK_STATE_INVALID' })
    assert.throws(() => service.cancelScan(task.id), { code: 'E_TASK_STATE_INVALID' })
    assert.throws(() => service.startScan(task.id), { code: 'E_TASK_STATE_INVALID' })
  })

  it('同一任务并发启动扫描返回 E_TASK_BUSY（BR-10 语义）', async () => {
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    service.startScan(task.id)
    assert.throws(() => service.startScan(task.id), { code: 'E_TASK_BUSY' })
    await waitJob(task.id)
  })

  it('未知任务：查询进度返回 E_TASK_NOT_FOUND', async () => {
    assert.throws(() => service.getScanJob('missing'), { code: 'E_TASK_NOT_FOUND' })
    assert.throws(() => service.pauseScan('missing'), { code: 'E_TASK_NOT_FOUND' })
  })
})
