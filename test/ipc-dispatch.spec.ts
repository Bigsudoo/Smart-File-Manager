/**
 * IPC 分发器：动作白名单、参数匹配、Problem 映射与端到端链路。
 *
 * 这一层是渲染层与主进程之间唯一的契约面，测试不依赖 Electron 运行时：
 * 直接把 dispatcher 当函数调用，验证请求形状与错误码。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, SCHEMA_VERSION, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { createDispatcher, type Invoke } from '../src/main/dispatch.ts'
import { INVOKE_CHANNEL, isAllowedAction } from '../src/main/routes.ts'
import { cleanup, fakePolicy, makeTempDir, touch } from './helpers.ts'

let workDir: string
let scanRoot: string
let db: Database
let invoke: Invoke

beforeEach(async () => {
  workDir = await makeTempDir('folio-ipc-work-')
  scanRoot = await makeTempDir('folio-ipc-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
  invoke = createDispatcher(new TaskService(db, fakePolicy()))
  await touch(scanRoot, '实验报告.pdf', 'content')
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(scanRoot)
})

interface ScanJobBody {
  status: string
  stats: { succeeded: number; skipped: number; failed: number }
}

/** FR-19：扫描是异步作业，这里轮询 GET /scan 到终态。 */
async function waitScan(taskId: string, timeoutMs = 15_000): Promise<ScanJobBody> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await invoke('GET /v1/tasks/' + taskId + '/scan')
    const job = result.body as ScanJobBody
    if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') return job
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`扫描作业未在 ${timeoutMs}ms 内结束：${taskId}`)
}

describe('动作白名单', () => {
  it('已登记动作被允许，未登记动作被拒绝', () => {
    assert.equal(isAllowedAction('POST /v1/tasks'), true)
    assert.equal(isAllowedAction('GET /v1/tasks/abc/proposals'), true)
    assert.equal(isAllowedAction('POST /v1/system/pick-directory'), true)
    assert.equal(isAllowedAction('DELETE /v1/tasks/abc/scan'), false)
    assert.equal(isAllowedAction('DELETE /v1/tasks/abc'), true)
    assert.equal(isAllowedAction('GET /v1/evil'), false)
    assert.equal(isAllowedAction('不是动作'), false)
  })

  it('通道名与路由表一致', () => {
    assert.equal(INVOKE_CHANNEL, 'folio/invoke')
  })
})

describe('分发与错误映射', () => {
  it('非法动作格式返回 400 + E_INVALID_ARGUMENT', async () => {
    const result = await invoke('随便写点什么')
    assert.equal(result.status, 400)
    assert.equal((result.body as { code: string }).code, 'E_INVALID_ARGUMENT')
  })

  it('未登记动作返回 400', async () => {
    const result = await invoke('DELETE /v1/tasks/abc/scan')
    assert.equal(result.status, 400)
    assert.equal((result.body as { code: string }).code, 'E_INVALID_ARGUMENT')
  })

  it('任务不存在返回 404 + E_TASK_NOT_FOUND，并带 traceId', async () => {
    const result = await invoke('GET /v1/tasks/not-exist')
    assert.equal(result.status, 404)
    const problem = result.body as { code: string; traceId: string; message: string }
    assert.equal(problem.code, 'E_TASK_NOT_FOUND')
    assert.ok(problem.traceId.length > 0)
    assert.ok(problem.message.length > 0)
  })

  it('业务规则冲突映射为 409（重复扫描）', async () => {
    const created = await invoke('POST /v1/tasks', { rangeRoots: [scanRoot] })
    const taskId = (created.body as { id: string }).id
    await invoke('POST /v1/tasks/' + taskId + '/scan')
    await waitScan(taskId)
    const again = await invoke('POST /v1/tasks/' + taskId + '/scan')
    assert.equal(again.status, 409)
    assert.equal((again.body as { code: string }).code, 'E_TASK_STATE_INVALID')
  })
})

describe('系统目录选择器（IF-02）', () => {
  it('返回系统对话框选择的绝对路径', async () => {
    const withHooks = createDispatcher(new TaskService(db, fakePolicy()), {
      pickDirectory: async () => ({ canceled: false, path: 'D:\\demo' }),
      saveTextFile: async () => ({ canceled: true, path: null }),
      revealPath: async () => ({ revealed: true }),
      notify: async () => ({ shown: false }),
    })
    const result = await withHooks('POST /v1/system/pick-directory', { title: '选择目录' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { canceled: false, path: 'D:\\demo' })
  })

  it('用户取消对话框时返回 canceled=true，不抛异常（IF-02）', async () => {
    const withHooks = createDispatcher(new TaskService(db, fakePolicy()), {
      pickDirectory: async () => ({ canceled: true, path: null }),
      saveTextFile: async () => ({ canceled: true, path: null }),
      revealPath: async () => ({ revealed: true }),
      notify: async () => ({ shown: false }),
    })
    const result = await withHooks('POST /v1/system/pick-directory')
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { canceled: true, path: null })
  })

  it('定位失败时明确失败（E_FEATURE_DISABLED）', async () => {
    const result = await invoke('POST /v1/system/reveal', { path: 'D:\\demo' })
    assert.equal(result.status, 422)
    assert.equal((result.body as { code: string }).code, 'E_FEATURE_DISABLED')
  })

  it('通知路由在注入系统能力时返回 shown', async () => {
    const withHooks = createDispatcher(new TaskService(db, fakePolicy()), {
      pickDirectory: async () => ({ canceled: true, path: null }),
      saveTextFile: async () => ({ canceled: true, path: null }),
      revealPath: async () => ({ revealed: true }),
      notify: async () => ({ shown: true }),
    })
    const result = await withHooks('POST /v1/system/notify', { title: '测试', body: '内容' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { shown: true })
  })

  it('未注入系统能力时明确失败（E_FEATURE_DISABLED）', async () => {
    const result = await invoke('POST /v1/system/pick-directory')
    assert.equal(result.status, 422)
    assert.equal((result.body as { code: string }).code, 'E_FEATURE_DISABLED')
  })

  it('按已选目录返回直接子目录，供排除目录树逐层展开（FR-03）', async () => {
    const withHooks = createDispatcher(new TaskService(db, fakePolicy()), {
      pickDirectory: async () => ({ canceled: false, path: 'D:\\demo' }),
      listDirectoryChildren: async (path) => ({ path, children: [path + '\\A', path + '\\B'] }),
      saveTextFile: async () => ({ canceled: true, path: null }),
      revealPath: async () => ({ revealed: true }),
      notify: async () => ({ shown: false }),
    })
    const result = await withHooks('POST /v1/system/list-directories', { path: 'D:\\demo' })
    assert.equal(result.status, 200)
    assert.deepEqual(result.body, { path: 'D:\\demo', children: ['D:\\demo\\A', 'D:\\demo\\B'] })
    const invalid = await withHooks('POST /v1/system/list-directories', { path: ' ' })
    assert.equal(invalid.status, 400)
  })
})

describe('端到端链路（经 IPC 表面）', () => {
  it('创建 → 扫描 → 预览 → 确认 → 执行 → 撤销', async () => {
    const created = await invoke('POST /v1/tasks', { rangeRoots: [scanRoot] })
    assert.equal(created.status, 201)
    const taskId = (created.body as { id: string }).id

    const scanned = await invoke('POST /v1/tasks/' + taskId + '/scan')
    assert.equal(scanned.status, 202)
    const job = await waitScan(taskId)
    assert.equal(job.status, 'completed')
    assert.equal(job.stats.succeeded, 1)

    const listed = await invoke('GET /v1/tasks/' + taskId + '/proposals')
    assert.equal(listed.status, 200)
    const page = listed.body as { items: Array<{ id: string; confidenceTier: string }>; counts: { total: number } }
    assert.equal(page.counts.total, 1)
    // 夹具仅有 PDF 扩展名，无有效文字层，仍允许用户核对后手动确认。
    assert.equal(page.items[0]?.confidenceTier, 'low')

    const patched = await invoke('PATCH /v1/tasks/' + taskId + '/proposals', {
      operations: [{ op: 'confirm', proposalIds: [page.items[0]!.id] }],
    })
    assert.equal((patched.body as { applied: number }).applied, 1)

    assert.equal((await invoke('POST /v1/tasks/' + taskId + '/executions', {})).status, 400)
    const confirmed = await invoke('GET /v1/tasks/' + taskId + '/proposals', { executionReady: true })
    const selected = (confirmed.body as { items: Array<{ id: string; targetPath: string }> }).items
    assert.equal(selected.length, 1)
    const executed = await invoke('POST /v1/tasks/' + taskId + '/executions', {
      selection: selected.map(({ id, targetPath }) => ({ proposalId: id, targetPath })),
    })
    assert.equal(executed.status, 202)
    const execution = executed.body as { executionId: string; status: string }
    assert.equal(execution.status, 'completed')

    const reverted = await invoke('POST /v1/tasks/' + taskId + '/reverts', {
      executionId: execution.executionId,
    })
    assert.equal(reverted.status, 202)
    assert.equal((reverted.body as { result: string }).result, 'completed')
  })

  it('健康检查返回真实数据库与模型状态', async () => {
    const health = await invoke('GET /v1/health')
    assert.equal(health.status, 200)
    const body = health.body as {
      version: string
      db: { ok: boolean; schemaVersion: number }
      model: { mode: string; status: string; hasKey: boolean }
    }
    assert.equal(body.version, '0.0.0-dev', '未注入时使用兜底版本')
    assert.equal(body.db.ok, true)
    assert.equal(body.db.schemaVersion, SCHEMA_VERSION, 'schema 版本必须来自 PRAGMA user_version')
    assert.equal(body.model.mode, 'rules')
    assert.equal(body.model.status, 'unavailable')
    assert.equal(body.model.hasKey, false)
  })

  it('导出变更清单经系统另存为写盘（取消时不写）', async () => {
    let captured: { fileName: string; content: string } | null = null
    const withExport = createDispatcher(new TaskService(db, fakePolicy()), {
      pickDirectory: async () => ({ canceled: true, path: null }),
      saveTextFile: async (options) => {
        captured = options
        return { canceled: false, path: 'D:\\out\\变更清单.csv' }
      },
      revealPath: async () => ({ revealed: true }),
      notify: async () => ({ shown: false }),
    })

    const created = await withExport('POST /v1/tasks', { rangeRoots: [scanRoot] })
    const taskId = (created.body as { id: string }).id
    const result = await withExport('POST /v1/tasks/' + taskId + '/exports', { format: 'csv' })
    assert.equal(result.status, 200)
    assert.equal((result.body as { canceled: boolean }).canceled, false)
    assert.equal((result.body as { rowCount: number }).rowCount, 0)
    const saved = captured as { fileName: string; content: string } | null
    assert.ok(saved)
    assert.equal(saved.fileName.endsWith('.csv'), true)
    assert.ok(saved.content.startsWith('\ufeff'))

    const canceled = await createDispatcher(new TaskService(db, fakePolicy()), {
      pickDirectory: async () => ({ canceled: true, path: null }),
      saveTextFile: async () => ({ canceled: true, path: null }),
      revealPath: async () => ({ revealed: true }),
      notify: async () => ({ shown: false }),
    })('POST /v1/tasks/' + taskId + '/exports', {})
    assert.equal((canceled.body as { canceled: boolean }).canceled, true)
  })

  it('未注入另存为能力时导出明确失败（E_FEATURE_DISABLED）', async () => {
    const created = await invoke('POST /v1/tasks', { rangeRoots: [scanRoot] })
    const taskId = (created.body as { id: string }).id
    const result = await invoke('POST /v1/tasks/' + taskId + '/exports', {})
    assert.equal(result.status, 422)
    assert.equal((result.body as { code: string }).code, 'E_FEATURE_DISABLED')
  })
})
