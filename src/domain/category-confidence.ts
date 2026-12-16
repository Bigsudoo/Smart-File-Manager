import { basename, dirname } from 'node:path'
import { titlePurposes } from './category-catalog.ts'
import { independentKeywords } from './content-purpose.ts'
import { canonicalLeaf, isCategoryTopic, isConcreteTopic, LEAF_EVIDENCE, LEAF_TOPICS } from './category-topics.ts'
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
  const source = placement.topicSource === 'user' ? '沿用你此前指定的分类'
    : placement.topicSource === 'dominant' ? '沿用本目录历史大类'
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

/** FR-06：小类适用性的证据文本只来自文件名与模型自述理由。 */
export function modelCategoryEvidenceText(fileName: string, reason: string): string {
  const title = fileName.replace(/\.[^.]+$/u, '')
  const explanation = reason.replace(/^模型建议(?:（仅依据文件名和相对路径）)?(?:[:：]|$)/u, '')
  return `${title}\n${explanation}`.normalize('NFKC').toLowerCase()
}

interface ModelLeafReview {
  confidenceTier?: 'low'
  reasonSuffix: string
}

function findLeafFragment(leaf: string, evidence: string): string | undefined {
  const words = new Set(evidence.match(/[\p{Script=Latin}\p{N}]+/gu))
  for (const term of leaf.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[\p{Script=Latin}\p{N}]+/gu) ?? []) {
    if (!/^\p{Script=Han}/u.test(term)) {
      if (words.has(term)) return term
      continue
    }
    const characters = Array.from(term)
    for (let length = 2; length <= characters.length; length += 1) {
      for (let start = 0; start + length <= characters.length; start += 1) {
        const fragment = characters.slice(start, start + length).join('')
        if (evidence.includes(fragment)) return fragment
      }
    }
  }
}

function findLeafEvidence(leaf: string, originalLeaf: string, evidence: string): string | undefined {
  const terms = LEAF_EVIDENCE.get(leaf)
  if (!terms) {
    return findLeafFragment(originalLeaf, evidence) ??
      (originalLeaf !== leaf ? findLeafFragment(leaf, evidence) : undefined)
  }
  const words = new Set(evidence.match(/[\p{Script=Latin}\p{N}]+/gu))
  return terms.find((term) => {
    const normalized = term.normalize('NFKC').toLowerCase()
    return /\p{Script=Han}/u.test(normalized) ? evidence.includes(normalized) : words.has(normalized)
  })
}

export function correctModelTopic(fileName: string, category: string): { topic: string; leaf: string | null } | undefined {
  if (!isCategoryTopic(category)) return
  const title = modelCategoryEvidenceText(fileName, '')
  const purposes = [...titlePurposes(title).keys()].filter(leaf => LEAF_TOPICS.get(leaf) === category)
  if (purposes.length) return { topic: category, leaf: purposes.length === 1 ? purposes[0]! : null }
  const matches = [...LEAF_TOPICS].filter(([leaf, topic]) => topic === category && title.includes(leaf))
  return { topic: category, leaf: matches.length === 1 ? matches[0]![0] : null }
}

/**
 * FR-06：四轮实测中，v1 误伤 62 条，v2 漏判场馆往返，v3 有 34 条被转入复核，
 * v4 补词后其他资料仍从回退基线的 10 条增至 29 条。字面证据不足以否定语义分类。
 * 保留证据判据，缺证据只标低档供用户复核，沿用原有的分类和落位流程。
 *
 * 场馆往返.txt 的理由「交通费用记录」没有考试、试卷等证据，考试资料降档。
 * 一层大厅周五起.md 的理由「暂停窗口办理通知」命中「通知」，保留通知公告。
 * 专项汇总.pdf 的理由「恒温箱重复性」命中「重复性」，保留实验报告。
 * 容器启动顺序.md 的文件名和理由命中「容器启动」，保留技术文档。
 */
export function reviewModelLeaf(fileName: string, category: string, reason: string): ModelLeafReview | undefined {
  if (!category || isCategoryTopic(category)) return

  const leaf = canonicalLeaf(category)
  const sourceLeaf = category !== leaf && leaf === '申请材料' ? leaf : category
  const evidenceWord = findLeafEvidence(leaf, sourceLeaf, modelCategoryEvidenceText(fileName, reason))
  return evidenceWord
    ? { reasonSuffix: `（依据：${evidenceWord}）` }
    : { confidenceTier: 'low', reasonSuffix: '；小类名缺少可核验证据，建议复核（不影响落位）' }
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
  const distinct = independentKeywords(classification.subdir, supported)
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
