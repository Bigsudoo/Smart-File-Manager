import { resolve } from 'node:path'
import type { Database } from './db.ts'
import { DomainError } from './errors.ts'
import { foldPath, isWithin, matchesExclusion } from './paths.ts'
import type { Exclusions, SearchScope } from './types.ts'

export interface SearchRow {
  id: string
  path: string
  root: string | null
  scope_json: string | null
  rel_path: string | null
  name: string | null
  file_type: string
  size: number
  mtime_ms: number
  snippet: string | null
  tokens: string | null
  reason: string | null
  snapshot_at: string
}

interface MoveRecord {
  seq: number
  from_path: string
  to_path: string
  size: number
  mtime_ms: number
  finished_at: string
}

export function searchRows(db: Database, scope: SearchScope | undefined, fileId?: string) {
  const indexed = scope?.type === 'index'
  if (indexed && scope.roots !== undefined && (!Array.isArray(scope.roots) ||
    scope.roots.some((root) => typeof root !== 'string' || !root.trim()))) {
    throw new DomainError('E_INVALID_ARGUMENT', '索引范围必须是目录路径列表')
  }
  const roots = indexed ? (scope.roots ?? []).map((root) => foldPath(resolve(root))) : []
  const args: string[] = []
  const clauses: string[] = []
  if (roots.length) {
    // index roots are canonical Windows paths; fold the lookup the same way as other path comparisons.
    clauses.push(process.platform === 'win32'
      ? 'LOWER(root) IN (SELECT value FROM json_each(?))' : 'root IN (SELECT value FROM json_each(?))')
    args.push(JSON.stringify(roots))
  }
  if (fileId !== undefined) {
    clauses.push(indexed ? 'id = ?' : 'f.id = ?')
    args.push(fileId)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const query = indexed
    ? `SELECT id, path, root, NULL AS scope_json, NULL AS rel_path, name, file_type, size, mtime_ms, snippet, tokens,
         NULL AS reason, updated_at AS snapshot_at FROM index_docs ${where}`
    : `SELECT f.id, f.abs_path AS path, NULL AS root, t.range_roots AS scope_json, f.rel_path, NULL AS name, f.file_type, f.size,
         f.mtime_ms, p.snippet, p.keywords AS tokens, p.reason, COALESCE(t.started_at, t.created_at) AS snapshot_at
         FROM files f JOIN tasks t ON t.id = f.task_id LEFT JOIN proposals p ON p.file_id = f.id ${where}`
  return {
    any: () => db.prepare(`SELECT 1 FROM (${query}) LIMIT 1`).get(...args) !== undefined,
    rows: () => db.prepare(query).iterate(...args) as unknown as Iterable<SearchRow>,
    first: () => db.prepare(query).get(...args) as unknown as SearchRow | undefined,
  }
}

/** Replays verified application moves and reversals over a saved snapshot, leaving historical paths intact. */
export function searchLocations(db: Database): (row: Pick<SearchRow, 'path' | 'size' | 'mtime_ms' | 'snapshot_at'>) => string {
  const changes = new Map<string, MoveRecord[]>()
  const rows = db.prepare(`SELECT e.rowid AS seq, e.from_path, e.to_path, f.size, f.mtime_ms, e.finished_at
    FROM execution_items e JOIN proposals p ON p.id = e.proposal_id JOIN files f ON f.id = p.file_id
    WHERE e.result = 'success' AND (SELECT state FROM journal j WHERE j.execution_item_id = e.id
      ORDER BY seq DESC LIMIT 1) = 'committed' ORDER BY e.rowid`).iterate() as unknown as Iterable<MoveRecord>
  for (const move of rows) {
    const key = foldPath(move.from_path)
    const history = changes.get(key)
    if (history) history.push(move)
    else changes.set(key, [move])
  }
  if (!changes.size) return (row) => row.path
  return (row) => {
    let path = row.path
    let applied = 0
    for (;;) {
      const next = changes.get(foldPath(path))?.find((event) => event.seq > applied &&
        event.finished_at >= row.snapshot_at && event.size === row.size && event.mtime_ms === row.mtime_ms)
      if (!next) return path
      path = next.to_path
      applied = next.seq
    }
  }
}

export function availableLocation(row: SearchRow, path: string, exclusions: Exclusions): boolean {
  const hasExclusions = exclusions.dirs.length || exclusions.keywords.length || exclusions.extensions.length
  return (path === row.path || authorizedRoots(row).some((root) => isWithin(path, root))) &&
    (!hasExclusions || (!matchesExclusion(row.path, exclusions) && !matchesExclusion(path, exclusions)))
}

export function authorizedRoots(row: SearchRow): string[] {
  if (row.root) return [row.root]
  if (!row.scope_json) return []
  return (JSON.parse(row.scope_json) as Array<{ path: string }>).map(({ path }) => path)
}
