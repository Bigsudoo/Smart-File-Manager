/**
 * IPC 路由表：OAS 路径 ↔ 领域服务方法。
 *
 * 依据 ADR-001 决策四（契约唯一真源）与本次实现修订：
 * 由于路径包含 `{taskId}` 这类动态段，Electron 无法为每个实例路径注册固定通道，
 * 因此改为**单通道** `folio/invoke`，载荷携带 `"METHOD /v1/..."`。
 * 通道内的动作必须命中下表，未登记的调用一律拒绝（白名单）。
 */

import type { ExecuteOptions, ListProposalsOptions, TaskService } from '../domain/service.ts'
import type { ModelConfig } from '../domain/model.ts'
import { DomainError } from '../domain/errors.ts'
import type { RecoveryReviewInput } from '../domain/recovery-review.ts'
import type {
  CreateTaskInput,
  IndexBuildInput,
  ProposalOperation,
  ResolveConflictGroupInput,
  ResolveConflictInput,
  SearchInput,
  SearchScope,
  SettingsPatch,
  Task,
} from '../domain/types.ts'

export interface RouteParams {
  [key: string]: string
}

/** 单通道名：渲染层只能通过它发起调用（见上方说明）。 */
export const INVOKE_CHANNEL = 'folio/invoke'

export interface RouteContext {
  params: RouteParams
  payload: unknown
  /** 由主进程注入的系统能力；领域服务不直接依赖 Electron。 */
  system: SystemHooks
}

interface DirectoryPickerOptions {
  title?: string
  multi?: boolean
  listChildren?: boolean
  initialDirectory?: string
}

/** 主进程系统能力（OAS system 分组）。 */
export interface SystemHooks {
  /** 应用版本（由主进程读取，health 展示用）；领域层不依赖 Electron。 */
  appVersion?: string
  /** 系统目录选择器（IF-02）：取消返回 canceled=true，不抛异常（FR-01）。 */
  pickDirectory(options: DirectoryPickerOptions): Promise<{ canceled: boolean; path: string | null; paths?: string[]; children?: string[] }>
  /** 列出已选择目录下的直接子目录，供批量排除按层展开目录树。 */
  listDirectoryChildren?(path: string): Promise<{ path: string; children: string[] }>
  /** 系统另存为对话框：把导出内容写到用户选择的位置；取消返回 canceled=true（FR-15）。 */
  saveTextFile(options: {
    fileName: string
    content: string
  }): Promise<{ canceled: boolean; path: string | null }>
  /** 在资源管理器中定位文件/目录（FR-14）；路径不存在时 revealed=false。 */
  revealPath(path: string): Promise<{ revealed: boolean }>
  openProposalFile?(task: Task, proposalId: string, existingConflictId?: string): Promise<{ opened: boolean }>
  openSearchFile?(path: string): Promise<{ opened: boolean }>
  clearApplicationLogs?(): Promise<{ cleared: string[]; failed: string[] }>
  /** 系统通知（FR-16）；按增量提示设置决定是否展示。 */
  notify(options: { title: string; body?: string }): Promise<{ shown: boolean }>
}

export type RouteHandler = (service: TaskService, ctx: RouteContext) => unknown | Promise<unknown>

export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  /** OAS 路径模板，段级参数写作 `{name}`。 */
  path: string
  operationId: string
  /** 传输层状态码提示；业务分支以 Problem.code 为准。 */
  status: number
  handle: RouteHandler
}

function body<T>(ctx: RouteContext): T {
  return (ctx.payload ?? {}) as T
}

function conflictReference(payload: unknown) {
  const id = (payload as { existingConflictId?: unknown } | null)?.existingConflictId
  if (id !== undefined && (typeof id !== 'string' || !id)) throw new DomainError('E_INVALID_ARGUMENT', '冲突编号无效')
  return id
}

export const ROUTES: Route[] = [
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/proposals/{proposalId}/preview',
    operationId: 'previewProposalFile',
    status: 200,
    handle: (service, ctx) => service.previewProposalFile(ctx.params.taskId!, ctx.params.proposalId!, conflictReference(ctx.payload)),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/proposals/{proposalId}/open',
    operationId: 'openProposalFile',
    status: 200,
    handle: (service, ctx) => {
      if (!ctx.system.openProposalFile) throw new DomainError('E_FEATURE_DISABLED', '当前环境未提供打开文件能力')
      const id = conflictReference(ctx.payload)
      return ctx.system.openProposalFile(service.getTask(ctx.params.taskId!), ctx.params.proposalId!, id)
    },
  },
  {
    method: 'POST',
    path: '/v1/tasks',
    operationId: 'createTask',
    status: 201,
    handle: (service, ctx) => service.createTask(body<CreateTaskInput>(ctx)),
  },
  {
    method: 'GET',
    path: '/v1/tasks',
    operationId: 'listTasks',
    status: 200,
    handle: (service, ctx) => service.listTasks(body<{ status?: string; limit?: number }>(ctx)),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}',
    operationId: 'getTask',
    status: 200,
    handle: (service, ctx) => service.getTask(ctx.params.taskId!),
  },
  {
    method: 'DELETE',
    path: '/v1/tasks/{taskId}',
    operationId: 'deleteTask',
    status: 200,
    handle: (service, ctx) => service.deleteTask(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/scan',
    operationId: 'startScan',
    status: 202,
    handle: (service, ctx) => service.startScan(ctx.params.taskId!),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/scan',
    operationId: 'getScanProgress',
    status: 200,
    handle: (service, ctx) => service.getScanJob(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/scan/cancel',
    operationId: 'cancelScan',
    status: 202,
    handle: (service, ctx) => service.cancelScan(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/scan/pause',
    operationId: 'pauseScan',
    status: 202,
    handle: (service, ctx) => service.pauseScan(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/scan/resume',
    operationId: 'resumeScan',
    status: 202,
    handle: (service, ctx) => service.resumeScan(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/system/pick-directory',
    operationId: 'pickDirectory',
    status: 200,
    handle: (_service, ctx) => ctx.system.pickDirectory(body<DirectoryPickerOptions>(ctx)),
  },
  {
    method: 'POST',
    path: '/v1/system/list-directories',
    operationId: 'listDirectories',
    status: 200,
    handle: (_service, ctx) => {
      if (!ctx.system.listDirectoryChildren) {
        throw new DomainError('E_FEATURE_DISABLED', '当前环境无法读取目录列表')
      }
      const { path } = body<{ path?: unknown }>(ctx)
      if (typeof path !== 'string' || !path.trim()) {
        throw new DomainError('E_INVALID_ARGUMENT', '目录路径无效')
      }
      return ctx.system.listDirectoryChildren(path)
    },
  },
  {
    method: 'POST',
    path: '/v1/system/reveal',
    operationId: 'revealPath',
    status: 200,
    handle: (_service, ctx) => ctx.system.revealPath(body<{ path: string }>(ctx).path),
  },
  {
    method: 'POST',
    path: '/v1/system/notify',
    operationId: 'notifyUser',
    status: 200,
    handle: (_service, ctx) =>
      ctx.system.notify(body<{ title: string; body?: string }>(ctx)),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/proposals',
    operationId: 'listProposals',
    status: 200,
    handle: (service, ctx) =>
      service.listProposals(ctx.params.taskId!, body<ListProposalsOptions>(ctx)),
  },
  {
    method: 'PATCH',
    path: '/v1/tasks/{taskId}/proposals',
    operationId: 'patchProposals',
    status: 200,
    handle: (service, ctx) => {
      const payload = body<{ operations?: ProposalOperation[] }>(ctx)
      return service.patchProposals(ctx.params.taskId!, payload.operations ?? [])
    },
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/conflicts',
    operationId: 'listConflicts',
    status: 200,
    handle: (service, ctx) => service.listConflicts(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/conflicts',
    operationId: 'detectConflicts',
    status: 200,
    handle: (service, ctx) => service.detectConflicts(ctx.params.taskId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/conflicts/{conflictId}',
    operationId: 'resolveConflict',
    status: 200,
    handle: (service, ctx) =>
      service.resolveConflict(ctx.params.taskId!, ctx.params.conflictId!, body<ResolveConflictInput>(ctx)),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/conflict-groups/resolve',
    operationId: 'resolveConflictGroup',
    status: 200,
    handle: (service, ctx) =>
      service.resolveConflictGroup(ctx.params.taskId!, body<ResolveConflictGroupInput>(ctx)),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/executions',
    operationId: 'startExecution',
    status: 202,
    handle: (service, ctx) => {
      const request = body<ExecuteOptions>(ctx)
      if (!Array.isArray(request.selection) || request.selection.length === 0) {
        throw new DomainError('E_INVALID_ARGUMENT', '执行前必须提交已核对的文件清单')
      }
      return service.execute(ctx.params.taskId!, request)
    },
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/duplicates',
    operationId: 'detectDuplicates',
    status: 200,
    handle: (service, ctx) => service.detectDuplicates(ctx.params.taskId!),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/executions',
    operationId: 'listExecutions',
    status: 200,
    handle: (service, ctx) => service.listExecutions(ctx.params.taskId!),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/executions/{executionId}',
    operationId: 'getExecution',
    status: 200,
    handle: (service, ctx) => service.getExecution(ctx.params.taskId!, ctx.params.executionId!),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/journal',
    operationId: 'listJournal',
    status: 200,
    handle: (service, ctx) =>
      service.listJournal(ctx.params.taskId!, body<{ limit?: number }>(ctx).limit),
  },
  {
    method: 'GET',
    path: '/v1/tasks/{taskId}/reverts/{revertId}',
    operationId: 'getRevert',
    status: 200,
    handle: (service, ctx) => service.getRevert(ctx.params.taskId!, ctx.params.revertId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/executions/{executionId}/retry',
    operationId: 'retryExecution',
    status: 202,
    handle: (service, ctx) =>
      service.retryExecution(ctx.params.taskId!, ctx.params.executionId!),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/reverts',
    operationId: 'startRevert',
    status: 202,
    handle: (service, ctx) =>
      service.revert(ctx.params.taskId!, body<{ executionId: string; mode?: 'all' | 'recoverableOnly' }>(ctx)),
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/exports',
    operationId: 'exportChangeList',
    status: 200,
    handle: async (service, ctx) => {
      const format = (body<{ format?: 'csv' | 'jsonl' }>(ctx).format ?? 'csv') as 'csv' | 'jsonl'
      const data = service.exportChangeList(ctx.params.taskId!, format)
      const saved = await ctx.system.saveTextFile({ fileName: data.fileName, content: data.content })
      return { canceled: saved.canceled, path: saved.path, fileName: data.fileName, rowCount: data.rowCount }
    },
  },
  {
    method: 'POST',
    path: '/v1/tasks/{taskId}/recovery',
    operationId: 'recoverPending',
    status: 200,
    handle: (service) => service.recover(),
  },
  {
    method: 'POST',
    path: '/v1/search',
    operationId: 'search',
    status: 200,
    handle: (service, ctx) => service.search(body<SearchInput>(ctx)),
  },
  {
    method: 'POST',
    path: '/v1/search/open',
    operationId: 'openSearchFile',
    status: 200,
    handle: async (service, ctx) => {
      if (!ctx.system.openSearchFile) throw new DomainError('E_FEATURE_DISABLED', '当前环境没有系统打开文件能力')
      const { fileId, scope } = body<{ fileId: string; scope: SearchScope }>(ctx)
      return ctx.system.openSearchFile(await service.searchResultPath(fileId, scope, true))
    },
  },
  {
    method: 'POST',
    path: '/v1/search/reveal',
    operationId: 'revealSearchFile',
    status: 200,
    handle: async (service, ctx) => {
      const { fileId, scope } = body<{ fileId: string; scope: SearchScope }>(ctx)
      return ctx.system.revealPath(await service.searchResultPath(fileId, scope, false))
    },
  },
  {
    method: 'GET',
    path: '/v1/recovery',
    operationId: 'listRecoveryReview',
    status: 200,
    handle: (service) => service.listRecoveryReviews(),
  },
  {
    method: 'POST',
    path: '/v1/recovery/{executionItemId}',
    operationId: 'resolveRecoveryReview',
    status: 200,
    handle: (service, ctx) => service.confirmRecoveryReview({
      ...body<Omit<RecoveryReviewInput, 'executionItemId'>>(ctx), executionItemId: ctx.params.executionItemId!,
    }),
  },
  {
    method: 'DELETE',
    path: '/v1/settings/application-data',
    operationId: 'clearApplicationData',
    status: 200,
    handle: (service, ctx) => {
      if (!ctx.system.clearApplicationLogs) throw new DomainError('E_FEATURE_DISABLED', '当前环境无法清除应用日志')
      return service.clearApplicationData(body<{ confirm: boolean }>(ctx).confirm, ctx.system.clearApplicationLogs)
    },
  },
  {
    method: 'GET',
    path: '/v1/indexes',
    operationId: 'listIndexes',
    status: 200,
    handle: (service) => service.listIndexes(),
  },
  {
    method: 'POST',
    path: '/v1/indexes',
    operationId: 'buildIndex',
    status: 202,
    handle: (service, ctx) => service.buildIndex(body<IndexBuildInput>(ctx)),
  },
  {
    method: 'DELETE',
    path: '/v1/indexes/{indexId}',
    operationId: 'deleteIndex',
    status: 204,
    handle: (service, ctx) => {
      service.deleteIndex(ctx.params.indexId!)
      return null
    },
  },
  {
    method: 'GET',
    path: '/v1/model/config',
    operationId: 'getModelConfig',
    status: 200,
    handle: (service) => service.getModelConfig(),
  },
  {
    method: 'PATCH',
    path: '/v1/model/config',
    operationId: 'patchModelConfig',
    status: 200,
    handle: (service, ctx) => service.patchModelConfig(body<Partial<ModelConfig>>(ctx)),
  },
  {
    method: 'PUT',
    path: '/v1/model/key',
    operationId: 'setModelKey',
    status: 200,
    handle: (service, ctx) => service.setModelKey(body<{ apiKey: string }>(ctx).apiKey),
  },
  {
    method: 'DELETE',
    path: '/v1/model/key',
    operationId: 'clearModelKey',
    status: 204,
    handle: (service) => {
      service.clearModelKey()
      return null
    },
  },
  {
    method: 'POST',
    path: '/v1/model/test',
    operationId: 'testModel',
    status: 200,
    handle: (service) => service.testModel(),
  },
  {
    method: 'POST',
    path: '/v1/model/preview',
    operationId: 'previewModelPayload',
    status: 200,
    handle: (service, ctx) => service.previewModelPayload(body<{ taskId?: string }>(ctx).taskId),
  },
  {
    method: 'POST',
    path: '/v1/model/discover',
    operationId: 'discoverLocalModels',
    status: 200,
    handle: (service, ctx) => service.discoverLocalModels(body<{ baseUrls?: string[] }>(ctx)),
  },
  {
    method: 'GET',
    path: '/v1/settings',
    operationId: 'getSettings',
    status: 200,
    handle: (service) => service.getSettings(),
  },
  {
    method: 'PATCH',
    path: '/v1/settings',
    operationId: 'patchSettings',
    status: 200,
    handle: (service, ctx) => service.patchSettings(body<SettingsPatch>(ctx)),
  },
  {
    method: 'POST',
    path: '/v1/settings/conflicts/auto-rename',
    operationId: 'enableAutoRenameConflicts',
    status: 200,
    handle: (service) => service.enableAutoRenameConflicts(),
  },
  {
    method: 'GET',
    path: '/v1/health',
    operationId: 'getHealth',
    status: 200,
    // 真实来源：数据库 PRAGMA user_version + 模型配置；版本由主进程注入（ADR-001 分层）。
    handle: (service, ctx) => service.getHealth(ctx.system.appVersion ?? '0.0.0-dev'),
  },
]

/** 段级匹配：模板段 `{name}` 匹配任意非空段，其余要求全等。 */
export function matchRoute(routePath: string, actualPath: string): RouteParams | null {
  const template = routePath.split('/').filter(Boolean)
  const actual = actualPath.split('/').filter(Boolean)
  if (template.length !== actual.length) return null
  const params: RouteParams = {}
  for (let i = 0; i < template.length; i += 1) {
    const t = template[i]!
    const a = actual[i]!
    if (t.startsWith('{') && t.endsWith('}')) {
      if (a === '') return null
      params[t.slice(1, -1)] = a
      continue
    }
    if (t !== a) return null
  }
  return params
}

/** 解析 `"POST /v1/tasks/xxx/scan"` 形式的动作。 */
export function parseAction(action: string): { method: string; path: string } | null {
  const match = /^([A-Z]+)\s+(\/\S*)$/.exec(action.trim())
  if (!match) return null
  return { method: match[1]!, path: match[2]! }
}

/** 动作是否在白名单内（preload 与主进程共用）。 */
export function isAllowedAction(action: string): boolean {
  const parsed = parseAction(action)
  if (!parsed) return false
  return ROUTES.some((route) => route.method === parsed.method && matchRoute(route.path, parsed.path) !== null)
}
