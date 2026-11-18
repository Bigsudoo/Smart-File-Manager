/**
 * 路径判定：规范化、范围匹配、排除项。
 *
 * 依据 docs/adr/003。当前为降级实现（无 Windows 句柄能力），
 * 规则与错误码保持一致；句柄级校验接入后，本模块的判定逻辑被句柄结果替代，
 * 但调用点与错误码不变。
 *
 * 关键约束：范围匹配必须按分隔符边界（PT-18），禁止 "Downloads2" 命中 "Downloads"。
 */

import { resolve, sep } from 'node:path'
import { DomainError } from './errors.ts'
import { isHardProtected, type ProtectedPolicy } from './policy.ts'
import type { Exclusions } from './types.ts'

/** 规范化用于比较的路径：绝对化、去尾部分隔符、统一分隔符、Windows 下大小写折叠。 */
export function foldPath(input: string): string {
  if (input.trim() === '') {
    throw new DomainError('E_INVALID_ARGUMENT', '路径不能为空')
  }
  if (input.includes('\u0000')) {
    throw new DomainError('E_INVALID_ARGUMENT', '路径不能包含 NUL 字符')
  }
  const resolved = resolve(input).replace(/[\\/]+$/, '')
  const unified = resolved.split('/').join(sep)
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

/** child 是否位于 parent 之下（含相等），按分隔符边界比较。 */
export function isWithin(child: string, parent: string): boolean {
  const c = foldPath(child)
  const p = foldPath(parent)
  return c === p || c.startsWith(`${p}${sep}`)
}

/** 目标必须落在任一授权根内，否则 E_PATH_OUT_OF_SCOPE（BR-04）。 */
export function assertWithinScope(target: string, scopes: readonly string[]): void {
  if (scopes.length === 0) {
    throw new DomainError('E_PATH_OUT_OF_SCOPE', '没有可用的授权范围', { target })
  }
  const inside = scopes.some((scope) => isWithin(target, scope))
  if (!inside) {
    throw new DomainError('E_PATH_OUT_OF_SCOPE', '目标路径超出授权范围', {
      target,
      scopes,
    })
  }
}

/** 命中硬保护目录即拒绝（BR-05）。 */
export function assertNotProtected(target: string, policy: ProtectedPolicy): void {
  if (isHardProtected(target, policy)) {
    throw new DomainError('E_PATH_PROTECTED', '目标位于受保护目录', { target })
  }
}

/**
 * 排除项判定（BR-06）：目录子树、文件名关键词、后缀三类，任一命中即排除。
 * 目录比较同样按分隔符边界。
 */
export function matchesExclusion(target: string, exclusions: Exclusions): boolean {
  const folded = foldPath(target)
  const fileName = folded.split(sep).pop() ?? folded

  for (const dir of exclusions.dirs) {
    if (dir.trim() === '') continue
    if (isWithin(target, dir)) return true
  }

  for (const keyword of exclusions.keywords) {
    if (keyword.trim() === '') continue
    if (folded.includes(keyword.toLowerCase())) return true
  }

  const dot = fileName.lastIndexOf('.')
  const ext = dot >= 0 ? fileName.slice(dot + 1) : ''
  for (const candidate of exclusions.extensions) {
    const normalized = candidate.toLowerCase().replace(/^\./, '')
    if (normalized !== '' && ext === normalized) return true
  }

  return false
}

/** 空排除项工厂，避免各处重复写 `{dirs:[],keywords:[],extensions:[]}`。 */
export function emptyExclusions(): Exclusions {
  return { dirs: [], keywords: [], extensions: [] }
}

/**
 * 一次性完成"可写目标"的全部校验（顺序固定，错误码可预测，见 ADR-003 D-4）：
 * 保护目录 → 授权范围 → 排除项。
 */
export function assertWritableTarget(
  target: string,
  scopes: readonly string[],
  exclusions: Exclusions,
  policy: ProtectedPolicy,
): void {
  assertNotProtected(target, policy)
  assertWithinScope(target, scopes)
  if (matchesExclusion(target, exclusions)) {
    throw new DomainError('E_PATH_EXCLUDED', '目标命中排除项', { target })
  }
}
