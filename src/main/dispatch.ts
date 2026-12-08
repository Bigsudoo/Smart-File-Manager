/**
 * IPC 分发器：把 `METHOD /v1/...` 动作映射到领域服务，并把异常统一转成 Problem。
 *
 * 依据 api/oas.yaml 的 Problem 结构与 ADR-001 决策四：
 * 状态码只是传输层提示，业务分支必须按 `code` 判断。
 */

import { randomUUID } from 'node:crypto'
import type { TaskService } from '../domain/service.ts'
import { DomainError, isDomainError, type ErrorCode } from '../domain/errors.ts'
import { matchRoute, parseAction, ROUTES, type SystemHooks } from './routes.ts'

export interface Problem {
  code: ErrorCode
  message: string
  details: Record<string, unknown>
  traceId: string
}

export interface InvokeResult {
  status: number
  body: unknown
}

export type Invoke = (action: string, payload?: unknown) => Promise<InvokeResult>

const STATUS_BY_CODE: Partial<Record<ErrorCode, number>> = {
  E_INVALID_ARGUMENT: 400,
  E_UNAUTHORIZED: 401,
  E_CLOUD_NOT_CONSENTED: 403,
  E_PERMISSION_DENIED: 403,
  E_TASK_NOT_FOUND: 404,
  E_TASK_BUSY: 409,
  E_TASK_STATE_INVALID: 409,
  E_SOURCE_CHANGED: 409,
  E_MOVE_STATE_UNKNOWN: 409,
  E_NAME_CONFLICT: 409,
  E_HASH_MISMATCH: 409,
  E_UNDO_WINDOW_EXPIRED: 409,
  E_UNDO_CONFLICT: 409,
  E_FILE_OCCUPIED: 409,
  E_PATH_OUT_OF_SCOPE: 422,
  E_PATH_PROTECTED: 422,
  E_PATH_EXCLUDED: 422,
  E_MODEL_OUTPUT_INVALID: 422,
  E_INDEX_LIMIT_EXCEEDED: 422,
  E_FEATURE_DISABLED: 422,
  E_MODEL_UNAVAILABLE: 503,
  E_INTERNAL: 500,
}

export function toProblem(error: unknown): { status: number; problem: Problem } {
  if (isDomainError(error)) {
    return {
      status: STATUS_BY_CODE[error.code] ?? 500,
      problem: {
        code: error.code,
        message: error.message,
        details: error.details,
        traceId: randomUUID(),
      },
    }
  }
  return {
    status: 500,
    problem: {
      code: 'E_INTERNAL',
      message: error instanceof Error ? error.message : String(error),
      details: {},
      traceId: randomUUID(),
    },
  }
}

/** 未注入系统能力时的兜底：明确失败，避免静默假装成功。 */
const DEFAULT_SYSTEM_HOOKS: SystemHooks = {
  appVersion: '0.0.0-dev',
  async pickDirectory() {
    throw new DomainError('E_FEATURE_DISABLED', '当前环境未提供系统目录选择器', {})
  },
  async saveTextFile() {
    throw new DomainError('E_FEATURE_DISABLED', '当前环境未提供系统另存为对话框', {})
  },
  async revealPath() {
    throw new DomainError('E_FEATURE_DISABLED', '当前环境未提供资源管理器定位能力', {})
  },
  async notify() {
    throw new DomainError('E_FEATURE_DISABLED', '当前环境未提供系统通知能力', {})
  },
}

export function createDispatcher(service: TaskService, system: SystemHooks = DEFAULT_SYSTEM_HOOKS): Invoke {
  return async (action, payload) => {
    const parsed = parseAction(action)
    if (!parsed) {
      const { status, problem } = toProblem(
        new DomainError('E_INVALID_ARGUMENT', `动作格式非法：${action}`, { action }),
      )
      return { status, body: problem }
    }

    const route = ROUTES.find(
      (candidate) => candidate.method === parsed.method && matchRoute(candidate.path, parsed.path) !== null,
    )
    if (!route) {
      const { status, problem } = toProblem(
        new DomainError('E_INVALID_ARGUMENT', `未登记的调用：${action}`, { action }),
      )
      return { status, body: problem }
    }

    const params = matchRoute(route.path, parsed.path) ?? {}
    try {
      const result = await route.handle(service, { params, payload, system })
      return { status: route.status, body: result }
    } catch (error) {
      const { status, problem } = toProblem(error)
      return { status, body: problem }
    }
  }
}
