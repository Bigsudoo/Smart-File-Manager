import { createHash, randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { basename, parse, resolve } from 'node:path'
import { withTransaction, type Database } from './db.ts'
import { DomainError } from './errors.ts'
import { assertWritableTarget, emptyExclusions, foldPath, matchesExclusion } from './paths.ts'
import type { ProtectedPolicy } from './policy.ts'
import { collectScanSnippets } from './scan-content.ts'
import { ScanControl, walkRoot } from './scan.ts'
import { searchLocations, searchRows } from './search-location.ts'
import type { ExclusionRuleItem, Exclusions, IndexBuildInput, IndexInfo, IndexPage } from './types.ts'

export function mergeSearchExclusions(rules: ExclusionRuleItem[], base = emptyExclusions()): Exclusions {
  const exclusions = { dirs: [...base.dirs], keywords: [...base.keywords], extensions: [...base.extensions] }
  for (const rule of rules) {
    if (!rule.enabled) continue
    const key = rule.type === 'dir' ? 'dirs' : rule.type === 'keyword' ? 'keywords' : 'extensions'
    exclusions[key].push(rule.value)
  }
  return exclusions
}

export function pruneExcludedIndexDocuments(db: Database, exclusions: Exclusions): void {
  const locate = searchLocations(db)
  const excluded: string[] = []
  for (const row of searchRows(db, { type: 'index' }).rows()) {
    const current = locate(row)
    if (matchesExclusion(row.path, exclusions) || matchesExclusion(current, exclusions)) excluded.push(row.id)
  }
  const remove = db.prepare('DELETE FROM index_docs WHERE id = ?')
  for (const id of excluded) remove.run(id)
}

export function rootIndexId(root: string): string {
  return createHash('sha1').update(root.replace(/[\\/]+$/, '').toLowerCase()).digest('hex').slice(0, 12)
}

export async function buildSearchIndex(
  db: Database, policy: ProtectedPolicy, input: IndexBuildInput, readExclusions: () => Exclusions,
): Promise<IndexPage> {
  if (!Array.isArray(input.roots) || input.roots.length === 0 ||
    input.roots.some((root) => typeof root !== 'string' || !root.trim())) {
    throw new DomainError('E_INVALID_ARGUMENT', '至少选择一个目录')
  }
  const items: IndexInfo[] = []
  for (const raw of input.roots) {
    const root = resolve(raw)
    if (root === parse(root).root) throw new DomainError('E_PATH_OUT_OF_SCOPE', '不能索引整个卷根', { root })
    assertWritableTarget(root, [root], readExclusions(), policy)
    const info = await lstat(root).catch(() => null)
    if (!info) throw new DomainError('E_PERMISSION_DENIED', '目录不可读', { root })
    if (info.isSymbolicLink() || foldPath(await realpath(root)) !== foldPath(root)) {
      throw new DomainError('E_PATH_OUT_OF_SCOPE', '不能索引经由符号链接或目录联接跳转的目录', { root })
    }
    if (!info.isDirectory()) throw new DomainError('E_INVALID_ARGUMENT', '索引目标必须是目录', { root })
    const walk = await walkRoot(root, {
      includeTypes: ['document', 'archive', 'image', 'video', 'other'],
      exclusions: readExclusions(), policy, skipProjectRoots: true, maxFiles: 100_001,
    })
    if (walk.stats.truncated) throw new DomainError('E_INDEX_LIMIT_EXCEEDED', '索引超过 10 万条，请缩小范围', { root })
    if (walk.stats.visitedDirs === 0 && walk.stats.unreadableDirs > 0) {
      throw new DomainError('E_PERMISSION_DENIED', '无法读取索引目录', { root })
    }
    const snippets = await collectScanSnippets(walk.files, {
      phase: 'parsing', total: 0, processed: 0, currentPath: null, control: new ScanControl(),
    }, async (file) => {
      try {
        const actual = await realpath(file)
        if (foldPath(actual) !== foldPath(file)) return null
        assertWritableTarget(actual, [root], readExclusions(), policy)
        return actual
      } catch {
        return null
      }
    }, true)
    const now = new Date().toISOString()
    const rules = readExclusions()
    assertWritableTarget(root, [root], rules, policy)
    const insert = db.prepare(`INSERT INTO index_docs
      (id, root, path, name, file_type, size, mtime_ms, snippet, tokens, updated_at, stale)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
    let documentCount = 0
    withTransaction(db, () => {
      db.prepare('DELETE FROM index_docs WHERE root = ? COLLATE NOCASE').run(root)
      for (const file of walk.files) {
        if (matchesExclusion(file.absPath, rules)) continue
        const name = basename(file.absPath)
        const snippet = snippets.get(file.absPath)?.snippet.replace(/\s+/g, ' ').trim().slice(0, 400) ?? ''
        insert.run(randomUUID(), root, file.absPath, name, file.fileType, file.size, Math.round(file.mtimeMs),
          snippet, `${name} ${snippet}`.toLowerCase().slice(0, 8000), now)
        documentCount++
      }
    })
    items.push({ indexId: rootIndexId(root), roots: [root], status: 'ready', documentCount, updatedAt: now, error: null })
  }
  return { items }
}
