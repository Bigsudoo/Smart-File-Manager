/** 分类预览的只读打开路径。IPC 只接收任务和建议 ID。 */
import { lstat, realpath } from 'node:fs/promises'
import { extname } from 'node:path'
import type { Database } from './db.ts'
import { DomainError } from './errors.ts'
import { assertWritableTarget, foldPath } from './paths.ts'
import type { ProtectedPolicy } from './policy.ts'
import type { Exclusions, Task } from './types.ts'

const OPENABLE_TYPES = new Set([
  '.pdf', '.txt', '.md', '.rtf', '.csv', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.odt', '.ods', '.odp', '.epub', '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tif', '.tiff', '.webp',
  '.mp4', '.mkv', '.mov', '.avi', '.webm', '.mp3', '.wav', '.flac', '.zip', '.rar', '.7z', '.gz', '.tar',
])

export async function resolveProposalOpenPath(db: Database, task: Task, proposalId: string, policy: ProtectedPolicy, existingConflictId?: string): Promise<string> {
  const row = db.prepare(`
    SELECT f.abs_path AS source, (
      SELECT e.to_path FROM execution_items e
      WHERE e.proposal_id = p.id AND e.result = 'success'
        AND NOT EXISTS (SELECT 1 FROM revert_items r WHERE r.execution_item_id = e.id AND r.result = 'reverted')
      ORDER BY e.rowid DESC LIMIT 1
    ) AS moved
    FROM proposals p JOIN files f ON f.id = p.file_id
    WHERE p.task_id = ? AND p.id = ?
  `).get(task.id, proposalId) as { source: string; moved: string | null } | undefined
  if (!row) throw new DomainError('E_INVALID_ARGUMENT', '建议不存在或不属于该任务')

  const existing = existingConflictId === undefined ? undefined : db.prepare(`
    SELECT original_target_path, existing_size, existing_mtime_ms FROM conflicts
    WHERE task_id = ? AND proposal_id = ? AND id = ? AND existing_size IS NOT NULL
  `).get(task.id, proposalId, existingConflictId) as
    { original_target_path: string | null; existing_size: number; existing_mtime_ms: number } | undefined
  if (existingConflictId !== undefined && !existing?.original_target_path) {
    throw new DomainError('E_INVALID_ARGUMENT', '无法确认原冲突文件，请重新扫描')
  }
  const target = existing?.original_target_path ?? row.moved ?? row.source
  return resolveOpenDocument(target, task.rangeRoots.map(({ path }) => path), task.exclusions, policy, true, existing)
}

export function canOpenDocument(path: string): boolean {
  return OPENABLE_TYPES.has(extname(path).toLowerCase())
}

export async function resolveOpenDocument(
  target: string, scopes: string[], exclusions: Exclusions, policy: ProtectedPolicy,
  requireOpenable = true, existing?: { existing_size: number; existing_mtime_ms: number },
): Promise<string> {
  if (policy.failClosed) throw new DomainError('E_PATH_PROTECTED', '保护清单不完整，无法核对文件')
  assertWritableTarget(target, scopes, exclusions, policy)
  if (requireOpenable && !canOpenDocument(target)) {
    throw new DomainError('E_FEATURE_DISABLED', '应用仅支持打开普通文档、图片、媒体和压缩包')
  }

  let info: Awaited<ReturnType<typeof lstat>>
  let canonical: string
  try {
    info = await lstat(target)
    canonical = await realpath(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new DomainError('E_INVALID_ARGUMENT', '文件已移动或不存在，无法打开')
    }
    throw new DomainError('E_PERMISSION_DENIED', '无法读取文件，检查访问权限后再试')
  }
  if (info.isSymbolicLink() || foldPath(canonical) !== foldPath(target)) {
    throw new DomainError('E_PATH_OUT_OF_SCOPE', '拒绝打开经由符号链接或目录联接跳转的文件')
  }
  if (!info.isFile()) throw new DomainError('E_INVALID_ARGUMENT', '目标不是普通文件')
  assertWritableTarget(canonical, scopes, exclusions, policy)
  if (existing && (info.size !== existing.existing_size || Math.round(info.mtimeMs) !== existing.existing_mtime_ms)) {
    throw new DomainError('E_INVALID_ARGUMENT', '目标文件已变化，请重新扫描后核对')
  }
  return canonical
}
