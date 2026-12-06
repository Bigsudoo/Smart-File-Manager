import { join, parse } from 'node:path'
import { CLASSIFICATION_SUBDIRS, lacksDocumentEvidence, UNCLASSIFIED_GROUP, type Classification } from './classify.ts'
import type { ScannedFile } from './types.ts'

export const OTHER_TOPIC = '其他资料'
export const FOLDED_PRESET_SUBDIRS = new Set([...CLASSIFICATION_SUBDIRS].map((subdir) => subdir.toLowerCase()))
export const CATEGORY_TOPICS = [
  '规章制度', '教学相关', '学术科研', '系统与技术', '申请与证明', '文书档案', OTHER_TOPIC, UNCLASSIFIED_GROUP,
] as const

export type CategoryTopic = (typeof CATEGORY_TOPICS)[number]

export function isCategoryTopic(value: unknown): value is CategoryTopic {
  return CATEGORY_TOPICS.some((topic) => value === topic)
}

export function isConcreteTopic(value: unknown): value is Exclude<CategoryTopic, typeof OTHER_TOPIC | typeof UNCLASSIFIED_GROUP> {
  return isCategoryTopic(value) && value !== OTHER_TOPIC && value !== UNCLASSIFIED_GROUP
}

export function guardModelTopic(value: unknown): CategoryTopic {
  if (isCategoryTopic(value)) return value
  console.warn('[分类] 模型返回白名单外的大类，已降级为「其他资料」')
  return OTHER_TOPIC
}

export function isUsableCategoryLeaf(leaf: string | null): leaf is string {
  return Boolean(leaf) && leaf !== UNCLASSIFIED_GROUP && leaf !== OTHER_TOPIC
}

export function categoryDirectoryCandidates(root: string, parent: string, leaf: string | null, allowPresetRoot: boolean): string[] {
  const parentDir = join(root, parent)
  if (parent === UNCLASSIFIED_GROUP || !isUsableCategoryLeaf(leaf) || leaf.toLowerCase() === parent.toLowerCase()) return [parentDir]
  const nested = join(parentDir, leaf)
  if (allowPresetRoot && FOLDED_PRESET_SUBDIRS.has(leaf.toLowerCase())) return [join(root, leaf), nested, parentDir]
  return [nested, parentDir]
}

export function needsCategoryReview(file: ScannedFile, classification: Classification): boolean {
  const leaf = classification.subdir.normalize('NFKC').replace(/[\s_.\p{Nd}\p{Pd}\p{Ps}\p{Pe}]+/gu, '')
  const snippet = /\p{L}/u.test(classification.snippet) ? classification.snippet : ''
  const numberedDocument = file.fileType === 'document' && !snippet && /^\p{Nd}+$/u.test(parse(file.absPath).name.trim())
  return file.size === 0 || numberedDocument || lacksDocumentEvidence(file, snippet) || !/\p{L}/u.test(leaf) ||
    /^(?:附件|材料|文档|文件|合成文档|空白文档|未命名|扫描件|影印件|无意义|乱码|untitled|document|file|scan)$/iu.test(leaf)
}
