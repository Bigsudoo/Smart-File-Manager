import { basename, dirname } from 'node:path'
import { canonicalLeaf, isBroadCategoryLeaf, isCategoryTopic, isConcreteTopic, LEAF_TOPICS, OTHER_TOPIC } from './category-topics.ts'
import type { CategoryPlacement } from './category-placement.ts'
import { analyzeRuleMatches, type Classification } from './classify.ts'
import type { Database } from './db.ts'
import { foldPath } from './paths.ts'
import type { ScannedFile } from './types.ts'

interface ConfirmedKeywords {
  directories: Set<string>
  owners: Map<string, Set<string>>
  byPrefix: Map<string, string[]>
}

export type ConfirmedCategoryEvidence = Map<string, ConfirmedKeywords>

export const NEW_CATEGORY_CONFIRMATION = '模型建议的新目录，待用户确认'

export function modelCategoryReason(reason: string, isNew: boolean, aliasResolved: boolean): string {
  const suffix = `；${NEW_CATEGORY_CONFIRMATION}`
  if (aliasResolved && reason.endsWith(suffix)) return reason.slice(0, -suffix.length)
  if (isNew && !reason.endsWith(NEW_CATEGORY_CONFIRMATION)) return `${reason}${suffix}`
  return reason
}

export function categoryPlacementReason(reason: string, placement: CategoryPlacement): string {
  const source = placement.topicSource === 'dominant' ? '沿用本目录历史大类'
    : placement.topicSource === 'batch' ? '沿用本批次同用途的大类'
    : placement.topicSource === 'mapped' ? '按用途映射大类'
    : placement.fallback === 'history' ? '复用本目录已确认的大类'
    : placement.fallback === 'default' ? '未能确定可用大类，需复核' : '本地模型归纳的目录层级'
  const compacted = placement.compacted ? '，相近的小类已合并' : ''
  const fallback = isConcreteTopic(placement.topic) ? '' : '，未分大类'
  const base = placement.reusedLeaf
    ? `${reason.replace(`；${NEW_CATEGORY_CONFIRMATION}`, '')}；复用本目录已确认的用途` : reason
  return `${base}；${source}${compacted}${fallback}，待用户确认`
}

/** 证据必须能在展示给用户的文件名或片段中找到。 */
export function verifiedCategoryKeywords(fileName: string, snippet: string, keywords: readonly string[]): string[] {
  const text = evidenceText(fileName, snippet)
  return [...new Set(keywords.map((keyword) => keyword.normalize('NFKC').trim().toLowerCase()))].filter(
    (keyword) => /^[\p{L}\p{N}][\p{L}\p{M}\p{N} -]{1,31}$/u.test(keyword) &&
      /\p{L}/u.test(keyword) && text.includes(keyword),
  )
}

function evidenceText(fileName: string, snippet: string): string {
  return `${fileName.replace(/\.[^.]+$/, '')}\n${snippet}`.normalize('NFKC').toLowerCase()
}

interface ModelLeafReview {
  topic: string
  leaf: string | null
  confidenceTier: 'medium' | 'low'
  note: string
}

/** FR-06：核验模型小类的适用性，对可用的预设和新小类使用同一证据标准。 */
export function reviewModelLeaf(
  fileName: string, category: string, classification: Classification, verifiedKeywords: readonly string[],
): ModelLeafReview | undefined {
  const fileText = evidenceText(fileName, '')
  if (isCategoryTopic(category)) {
    const matches = [...LEAF_TOPICS].filter(([name, topic]) => topic === category && fileText.includes(name))
    const leaf = matches.length === 1 ? matches[0]![0] : null
    return { topic: category, leaf, confidenceTier: 'medium', note: '模型把小类填成了大类名，已按大类处理' }
  }
  // 泛词按原有规则处理，只有可作小类的名称才进入证据校验。
  if (verifiedKeywords.length > 0 || isBroadCategoryLeaf(category)) return

  const reason = classification.reason.replace(/^模型建议(?:（仅依据文件名和相对路径）)?(?:：|$)/u, '')
  const evidence = evidenceText(fileName, [classification.snippet, reason, ...classification.keywords].join('\n'))
  const leaf = canonicalLeaf(category)
  const supported = [category, leaf].some((name) => {
    const letters = Array.from(name.normalize('NFKC').toLowerCase())
    return letters.slice(1).some((letter, index) => evidence.includes(letters[index]! + letter))
  })
  if (supported) return
  return { topic: OTHER_TOPIC, leaf: category, confidenceTier: 'low', note: '小类名缺少可核验证据，已放入其他资料待复核' }
}

function readConfirmedKeywords(db: Database, taskId: string, root: string): ConfirmedKeywords {
  const rows = db.prepare(`
    SELECT e.from_path, e.to_path, p.keywords, p.snippet
    FROM execution_items e JOIN proposals p ON p.id = e.proposal_id
    WHERE e.result = 'success' AND p.status = 'confirmed' AND e.task_id <> ?
      AND e.task_id IN (SELECT task_id FROM scope_items WHERE path = ? COLLATE NOCASE)
      AND NOT EXISTS (
        SELECT 1 FROM revert_items r WHERE r.execution_item_id = e.id AND r.result = 'reverted'
      )
    ORDER BY e.rowid DESC LIMIT 2000
  `).iterate(taskId, root) as Iterable<{ from_path: string; to_path: string; keywords: string; snippet: string }>
  const directories = new Set<string>()
  const owners = new Map<string, Set<string>>()
  const rootKey = foldPath(root)
  for (const row of rows) {
    const dir = dirname(row.to_path)
    const parent = dirname(dir)
    if (foldPath(dirname(parent)) !== rootKey || !isConcreteTopic(basename(parent))) continue
    const target = foldPath(dir)
    directories.add(target)
    let keywords: unknown
    try {
      keywords = JSON.parse(row.keywords)
    } catch {
      continue
    }
    if (!Array.isArray(keywords)) continue
    const terms = verifiedCategoryKeywords(basename(row.from_path), row.snippet,
      keywords.filter((term): term is string => typeof term === 'string'))
    for (const term of terms) {
      const matches = owners.get(term) ?? new Set<string>()
      matches.add(target)
      owners.set(term, matches)
    }
  }
  const byPrefix = new Map<string, string[]>()
  for (const term of owners.keys()) {
    const prefix = term.slice(0, 2)
    const terms = byPrefix.get(prefix) ?? []
    terms.push(term)
    byPrefix.set(prefix, terms)
  }
  return { directories, owners, byPrefix }
}

/** D-01：只保留已确认类别的高档，并逐文件核验两个不同的主题关键词。 */
export function confirmedHighKeywords(
  db: Database,
  evidence: ConfirmedCategoryEvidence,
  input: { taskId: string; root: string; targetDir: string; file: ScannedFile; classification: Classification },
): string[] | undefined {
  const { taskId, root, targetDir, file, classification } = input
  if (classification.confidenceTier === 'low' || !/\p{L}/u.test(classification.snippet) ||
      (classification.confidenceTier !== 'high' && !classification.modelHighCandidate)) return

  const rules = analyzeRuleMatches(file, classification.snippet)
  if (rules.matchedSubdirs.some((subdir) => foldPath(subdir) !== foldPath(classification.subdir))) return
  const rootKey = foldPath(root)
  const cached = evidence.get(rootKey)
  const confirmed = cached ?? readConfirmedKeywords(db, taskId, root)
  if (!cached) evidence.set(rootKey, confirmed)

  const target = foldPath(targetDir)
  if (!confirmed.directories.has(target)) return
  const terms = verifiedCategoryKeywords(basename(file.absPath), classification.snippet,
    [...rules.matchedKeywords, ...classification.keywords])
  const supported = terms.filter((term) => rules.matchedKeywords.includes(term) || confirmed.owners.get(term)?.has(target))
  const distinct = supported.filter((term) => !supported.some((other) => other !== term && other.includes(term)))
  if (distinct.length < 2) return

  const text = evidenceText(basename(file.absPath), classification.snippet)
  for (let offset = 0; offset < text.length - 1; offset += 1) {
    for (const term of confirmed.byPrefix.get(text.slice(offset, offset + 2)) ?? []) {
      if (!text.startsWith(term, offset)) continue
      const matches = confirmed.owners.get(term)!
      if (matches.size !== 1 || !matches.has(target)) return
    }
  }
  return distinct.slice(0, 8)
}
