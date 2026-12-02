/** FR-05、BR-06：从已执行的整理记录推导仅用于扫描的分类目录。 */

import { isAbsolute, join, parse, relative, sep } from 'node:path'
import type { Database } from './db.ts'
import { foldPath, isWithin, matchesExclusion } from './paths.ts'
import type { Exclusions } from './types.ts'

export function deriveCategoryRoots(db: Database, scopes: readonly string[], exclusions?: Exclusions): string[] {
  if (scopes.length === 0) return []
  const targets = db.prepare(`
    SELECT p.target_path FROM execution_items e
    JOIN proposals p ON p.id = e.proposal_id
    LEFT JOIN revert_runs r ON r.id = e.execution_id
    WHERE e.result = 'success' AND r.id IS NULL AND e.id NOT IN (
      SELECT execution_item_id FROM revert_items WHERE result = 'reverted'
    )
  `).iterate() as Iterable<{ target_path: string }>
  const orderedScopes = [...scopes].sort((a, b) => foldPath(b).length - foldPath(a).length)
  const roots = new Map<string, string>()
  for (const { target_path: target } of targets) {
    if (!isAbsolute(target) || (exclusions && matchesExclusion(target, exclusions))) continue
    const scope = orderedScopes.find((path) => isWithin(target, path))
    if (!scope) continue
    const parts = relative(scope, target).split(sep)
    if (parts.length < 2) continue
    const directory = join(scope, parts[0]!)
    if (exclusions && matchesExclusion(directory, exclusions)) continue
    roots.set(foldPath(directory), directory)
  }
  return [...roots.values()]
}

/** 保持建议目标原有的授权根选择顺序。 */
export function pickScopeRoot(absPath: string, scopes: readonly string[]): string {
  const lowered = absPath.toLowerCase()
  const hit = scopes.find((scope) => {
    const folded = scope.toLowerCase().replace(/[\\/]+$/, '')
    return lowered === folded || lowered.startsWith(`${folded}\\`) || lowered.startsWith(`${folded}/`)
  })
  return hit ?? scopes[0] ?? parse(absPath).root
}
