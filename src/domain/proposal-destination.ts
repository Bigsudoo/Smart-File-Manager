/** 编辑整理建议的目标，文件操作留给确认后的执行事务。 */
import { basename, dirname, extname, join } from 'node:path'
import { DomainError } from './errors.ts'
import type { ProposalOperation } from './types.ts'

export interface ProposalDestinationRow {
  status: string
  target_path: string
  abs_path: string
  action: string
  topic: string | null
  reason: string
}

export function editProposalDestination(row: ProposalDestinationRow, operation: Extract<ProposalOperation, { op: 'setTarget' | 'renameFile' }>) {
  const existingName = basename(row.action === 'rename' ? row.target_path : row.abs_path)
  if (operation.op === 'setTarget') {
    const directory = basename(operation.targetPath).toLowerCase() === existingName.toLowerCase()
      ? dirname(operation.targetPath) : operation.targetPath
    return { directory, target: join(directory, existingName), topic: basename(directory), reason: '目标目录由用户指定', renamed: false }
  }

  if (operation.proposalIds.length !== 1 || row.status === 'excluded') {
    throw new DomainError('E_INVALID_ARGUMENT', '只能手动重命名单条未排除的建议')
  }
  const { fileStem } = operation
  const extension = extname(row.abs_path)
  if (typeof fileStem !== 'string' || fileStem.trim() !== fileStem || fileStem === '' || fileStem.endsWith('.') ||
      /[<>:"/\\|?*\p{Cc}]/u.test(fileStem) || fileStem.length + extension.length > 255 ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])\s*(?:\.|$)/iu.test(fileStem)) {
    throw new DomainError('E_INVALID_ARGUMENT', '文件名为空、含非法字符、属于系统保留名或过长')
  }
  const directory = dirname(row.target_path)
  const note = '文件名由用户指定，待确认执行'
  const reason = row.reason.includes(note) ? row.reason : [row.reason, note].filter(Boolean).join('；')
  return { directory, target: join(directory, `${fileStem}${extension}`), topic: row.topic, reason, renamed: true }
}
