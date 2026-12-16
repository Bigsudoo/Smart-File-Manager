import { titlePurposes } from './category-catalog.ts'
import { isCategoryTopic, isConcreteTopic, LEAF_TOPICS } from './category-topics.ts'
import type { CategoryPlacement } from './category-placement.ts'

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

export function correctModelTopic(fileName: string, category: string): { topic: string; leaf: string | null } | undefined {
  if (!isCategoryTopic(category)) return
  const title = fileName.replace(/\.[^.]+$/u, '').normalize('NFKC').toLowerCase()
  const purposes = [...titlePurposes(title).keys()].filter(leaf => LEAF_TOPICS.get(leaf) === category)
  if (purposes.length) return { topic: category, leaf: purposes.length === 1 ? purposes[0]! : null }
  const matches = [...LEAF_TOPICS].filter(([leaf, topic]) => topic === category && title.includes(leaf))
  return { topic: category, leaf: matches.length === 1 ? matches[0]![0] : null }
}
