/**
 * 领域错误。
 *
 * 错误码与 `api/oas.yaml` 的 ErrorCode 枚举一一对应，
 * 业务规则映射见 docs/adr/003 §7 与 docs/srs.md 第 6 章。
 */

export type ErrorCode =
  | 'E_INVALID_ARGUMENT'
  | 'E_UNAUTHORIZED'
  | 'E_CLOUD_NOT_CONSENTED'
  | 'E_PERMISSION_DENIED'
  | 'E_TASK_NOT_FOUND'
  | 'E_TASK_BUSY'
  | 'E_TASK_STATE_INVALID'
  | 'E_SOURCE_CHANGED'
  | 'E_MOVE_STATE_UNKNOWN'
  | 'E_NAME_CONFLICT'
  | 'E_HASH_MISMATCH'
  | 'E_UNDO_WINDOW_EXPIRED'
  | 'E_UNDO_CONFLICT'
  | 'E_FILE_OCCUPIED'
  | 'E_PATH_OUT_OF_SCOPE'
  | 'E_PATH_PROTECTED'
  | 'E_PATH_EXCLUDED'
  | 'E_MODEL_OUTPUT_INVALID'
  | 'E_INDEX_LIMIT_EXCEEDED'
  | 'E_FEATURE_DISABLED'
  | 'E_MODEL_UNAVAILABLE'
  | 'E_INTERNAL'

export class DomainError extends Error {
  readonly code: ErrorCode
  readonly details: Record<string, unknown>

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'DomainError'
    this.code = code
    this.details = details
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError
}
