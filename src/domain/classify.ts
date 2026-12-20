/**
 * 分类器适配层（ADR-005：模型只做语义建议，确定性逻辑留在本地）。
 *
 * 字面/同义词组（快）→ 模型（慢）：优先匹配文件名与正文线索，歧义项交给模型。
 * 无论规则还是模型，输出都只是建议层数据，目标路径仍要过本地路径校验，执行仍由执行器完成。
 *
 * 本文件另提供"零成本歧义判定"：同一份规则匹配结果既给出建议，也给出是否值得
 * 交给模型复核（unmatched / rule-conflict / medium-confidence），避免全量送模型。
 */

import type { ConfidenceTier, FileType, ScannedFile } from './types.ts'
import { PURPOSES, titlePurposes } from './category-catalog.ts'
import { contentEvidence, independentKeywords } from './content-purpose.ts'
import { scanTiming } from './scan-timing.ts'

export interface Classification {
  /** 建议的目标子目录名。 */
  subdir: string
  /** 分类建议的主题键，用于归纳大类。 */
  topic: string | null
  keywords: string[]
  snippet: string
  confidenceTier: ConfidenceTier
  modelReason?: string | null
  modelTrigger?: { kind: 'conflict' | 'template'; quote: string }
  modelQuote?: { leaf: string; start: number; length: number }
  /** 大类误填修正得到的目标，经过范围和排除项检查。 */
  modelReviewDirectory?: string
  reason: string
}

export interface ModelAdapter {
  readonly name: string
  classify(file: ScannedFile, snippet?: string, snippetNote?: string | null): Classification
}

export type RuleSource = 'common' | 'corpus' | 'mixed'

interface Rule {
  keyword: string | string[] | RegExp
  subdir: string
  /** 仅标题规则可用此标志限定文档类型。 */
  documentOnly: boolean
  fileNameOnly?: boolean
  /** 主题词要求完整用途标题；同义词组只凭文件名落位，最高为中档。 */
  weakEvidence?: boolean
  source: RuleSource
}

// corpus 取自既有评测语料，存在过拟合风险。mixed 为通用词与语料驱动词共用的同义词组。
const RULES: Rule[] = [
  { keyword: '实验', subdir: '实验报告', documentOnly: true, weakEvidence: true, source: 'common' },
  { keyword: ['作业', '复习题', '练习题', '习题', '练习'], subdir: '作业', documentOnly: false, fileNameOnly: true, weakEvidence: true, source: 'common' },
  { keyword: '论文', subdir: '文献', documentOnly: true, weakEvidence: true, source: 'common' },
  { keyword: '文献', subdir: '文献', documentOnly: true, weakEvidence: true, source: 'common' },
  { keyword: ['课件', '课程讲义', '授课讲义', '课程講義', '講義', '讲义', '授课材料', '教学材料'],
    subdir: '课件', documentOnly: false, fileNameOnly: true, weakEvidence: true, source: 'common' },
  { keyword: 'ppt', subdir: '课件', documentOnly: false, source: 'common' },
  { keyword: '笔记', subdir: '笔记', documentOnly: true, source: 'common' },
  { keyword: ['会议纪要', '会议记录', '碰头记录', '讨论记录', '例会纪要', '周会纪要', '会谈纪要'],
    subdir: '会议纪要', documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'common' },
  { keyword: ['采购合同', '租赁合同', '劳动合同', '合同协议', '合同', '协议', '合约'],
    subdir: '合同协议', documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'mixed' },
  { keyword: ['增值税发票', '电子发票', '报销凭证', '票据报销', '票据', '发票', '收据', '报销单'],
    subdir: '票据', documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'mixed' },
  { keyword: '技术文档', subdir: '技术文档', documentOnly: true, fileNameOnly: true, source: 'corpus' },
  { keyword: '通知公告', subdir: '通知公告', documentOnly: true, fileNameOnly: true, source: 'corpus' },
  { keyword: '读书摘录', subdir: '笔记', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '题解', subdir: '作业', documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'common' },
  { keyword: ['期末试题', '期中试题', '模拟试题', '历年真题', '考试真题'], subdir: '考试资料', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '试卷', subdir: '考试资料', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '考卷', subdir: '考试资料', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '考试大纲', subdir: '考试资料', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '教材', subdir: '教材与参考资料', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '参考书', subdir: '教材与参考资料', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '教学大纲', subdir: '教学管理', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '评价标准', subdir: '教学管理', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '评分细则', subdir: '教学管理', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: '课程表', subdir: '教学管理', documentOnly: true, fileNameOnly: true, source: 'common' },
  { keyword: /^第[一二三四五六七八九十百零〇\d]+[节章讲卷篇]/u, subdir: '书籍', documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'common' },
  { keyword: /^第\d+[节章讲卷篇]/u, subdir: '书籍', documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'common' },
  { keyword: ['上册', '下册', '中册', '卷一', '卷二', '全集', '文集'], subdir: '书籍',
    documentOnly: true, fileNameOnly: true, weakEvidence: true, source: 'common' },
]

const UNCLASSIFIED = '未归类'
export const CLASSIFICATION_SUBDIRS: ReadonlySet<string> = new Set([
  ...PURPOSES.map(([, leaf]) => leaf),
  ...RULES.map((rule) => rule.subdir),
  UNCLASSIFIED,
])

/** 歧义原因：交给模型复核的理由，必须可解释（BR-07、D-01）。 */
export type AmbiguityReason = 'unmatched' | 'weak-purpose' | 'medium-confidence' | 'rule-conflict'

/** 规则匹配分析：建议 + 解释 + 是否需要模型复核。 */
export interface RuleMatchAnalysis {
  classification: Classification
  matchedSubdirs: string[]
  matchedKeywords: string[]
  isAmbiguous: boolean
  ambiguityReasons: AmbiguityReason[]
  contentReview?: { named: string; reason: string; conflict: boolean }
  ruleSource?: RuleSource
}

interface MatchedRule {
  rule: Rule
  keyword: string
  source: string
  supportsPurpose: boolean
}

const DOCUMENT_FORMAT = /\.(?:docx?|xlsx?|pptx?|pdf)$/iu
const GENERIC_NAME = /^(?:附件|材料|文档|文件|未命名|新建文档|扫描件|影印件|文档副本|office|word|pdf|scan|file|document|attachment)?$/iu

/** 数字或通用占位名只提供格式线索，无法区分正文为空的文档。 */
export function lacksDocumentEvidence(file: ScannedFile, snippet: string): boolean {
  if (snippet.trim() || file.fileType !== 'document' || !DOCUMENT_FORMAT.test(file.relPath)) return false
  return file.relPath.replace(DOCUMENT_FORMAT, '').split(/[\\/]/).every((part) =>
    GENERIC_NAME.test(part.normalize('NFKC').replace(/[\s_.\p{Nd}\p{Pd}\p{Ps}\p{Pe}]+/gu, '')),
  )
}

function judge(file: ScannedFile, snippet: string, snippetNote: string | null): RuleMatchAnalysis {
  const end = scanTiming()?.timeRule()
  try {
    return matchRules(file, snippet, snippetNote)
  } finally {
    end?.()
  }
}

function matchKeyword(keyword: Rule['keyword'], text: string): string | undefined {
  if (typeof keyword === 'string') return text.includes(keyword) ? keyword : undefined
  if (Array.isArray(keyword)) return keyword.find((term) => text.includes(term))
  if (!keyword.unicode) throw new TypeError('正则分类规则必须使用 u 标志')
  return text.match(keyword)?.[0]
}

function matchRules(file: ScannedFile, snippet: string, snippetNote: string | null): RuleMatchAnalysis {
  const baseName = file.absPath.split(/[\\/]/).pop() ?? file.absPath
  const loweredName = baseName.toLowerCase()
  const title = loweredName.replace(/\.[^.]+$/, '').replace(/\s*[（(]\d+[）)]\s*$/u, '').trim()
  const loweredSnippet = snippet.toLowerCase()
  const industrialWork = /(?:吊装|施工|动火|高空|高处|焊接|带电|爆破|起重|装卸|检修|现场|有限空间|特种|叉车|生产)作业/gu
  const educationSnippet = loweredSnippet.replace(industrialWork, '')
  const educationName = loweredName.replace(industrialWork, '')
  const isDocument = file.fileType === 'document'

  const matched: MatchedRule[] = []
  const purposes = titlePurposes(title)
  for (const rule of RULES) {
    if (rule.fileNameOnly && rule.documentOnly && !isDocument) continue
    // 演示文稿的格式不能盖过明确的用途，如「项目计划.pptx」。
    if (purposes.size && rule.keyword === 'ppt' && !title.includes('ppt')) continue
    if ((rule.keyword === '论文' && purposes.has('论文')) || (rule.keyword === '实验' && purposes.has('实验数据') && !title.includes('实验报告'))) continue
    const grouped = Array.isArray(rule.keyword)
    const inName = matchKeyword(rule.keyword, rule.subdir === '作业' ? educationName : loweredName)
    const inSnippet = (!rule.fileNameOnly || grouped && rule.subdir !== '书籍') &&
      matchKeyword(rule.keyword, rule.subdir === '作业' ? educationSnippet : loweredSnippet)
    const keyword = inName || inSnippet
    if (!keyword) continue
    // 章节和分册标记是书籍的兜底线索。已有明确用途的标题（如「第8章复习题」）沿用其用途。
    if (rule.subdir === '书籍' && matched.some((entry) => entry.supportsPurpose && entry.rule.subdir !== '书籍')) continue

    const source = inName ? (inSnippet === keyword ? '文件名与正文' : '文件名') : '正文'
    const supportsPurpose = Boolean(inName && (grouped || rule.keyword instanceof RegExp || !rule.weakEvidence || title.endsWith(rule.subdir)))
    matched.push({ rule, keyword, source, supportsPurpose })
  }

  for (const [subdir, keyword] of purposes) {
    matched.push({
      rule: { keyword, subdir, documentOnly: false, fileNameOnly: true, source: 'common' },
      keyword, source: '文件名', supportsPurpose: true,
    })
  }

  const matchedSubdirs = [...new Set(matched.map((entry) => entry.rule.subdir))]
  const matchedKeywords = [...new Set(matched.map(({ keyword }) => keyword))]
  const bodyMatches = matched.filter(({ source }) => source !== '文件名')
  const bodyKeywords = [...new Set(bodyMatches.map(({ keyword }) => keyword))]
  const literalBody = bodyMatches.filter(({ rule }) => typeof rule.keyword === 'string')
  const literalBodyKeywords = [...new Set(literalBody.map(({ keyword }) => keyword))]
  const strongBody = isDocument && matchedSubdirs.length === 1 && literalBodyKeywords.length >= 2
  // 不按词表顺序在多个明确用途间猜测，交给歧义闸门或用户复核。
  if (purposes.size && new Set(matched.filter(entry => entry.supportsPurpose).map(entry => entry.rule.subdir)).size > 1) {
    return {
      classification: { subdir: UNCLASSIFIED, topic: null, keywords: matchedKeywords, snippet,
        confidenceTier: 'low', reason: '文件名包含多种用途：' + matchedSubdirs.join('、') + '，需复核' },
      matchedSubdirs, matchedKeywords, isAmbiguous: true, ambiguityReasons: ['rule-conflict'],
    }
  }
  const first = matched.find((entry) => entry.supportsPurpose) ?? (strongBody ? literalBody[0] : undefined)
  if (!first && isDocument &&
    /\bisbn\s*[-:]?\s*(?:\d[-\s]*){10,13}/iu.test(snippet) &&
    /出版社|出版发行|著者|作者|publisher|copyright/iu.test(snippet)) {
    return {
      classification: {
        subdir: '书籍', topic: '书籍', keywords: ['ISBN', '出版信息'],
        snippet, confidenceTier: 'medium', reason: '正文同时包含 ISBN 和出版信息',
      },
      matchedSubdirs: ['书籍'],
      matchedKeywords: ['ISBN', '出版信息'],
      isAmbiguous: false,
      ambiguityReasons: [],
      ruleSource: 'common',
    }
  }

  if (!first) {
    const oneBodyKeyword = bodyKeywords.length === 1 && matched.every(({ source }) => source === '正文')
    const reason = lacksDocumentEvidence(file, snippet)
      ? [snippetNote, '只有编号或通用文件名，缺少分类证据，需复核'].filter(Boolean).join('；')
      : oneBodyKeyword ? `正文仅命中关键词「${bodyKeywords[0]}」，文件用途需复核`
      : matchedKeywords.length > 0
      ? `命中线索「${matchedKeywords.join('、')}」，尚不能确认文件用途，需复核`
      : snippet ? '文件名与正文未提供明确用途，需复核'
        : (snippetNote ?? '文件名未提供明确用途，需复核')
    return {
      classification: {
        subdir: UNCLASSIFIED,
        topic: null,
        keywords: matchedKeywords,
        snippet,
        confidenceTier: oneBodyKeyword ? 'medium' : 'low',
        reason,
      },
      matchedSubdirs,
      matchedKeywords,
      isAmbiguous: true,
      ambiguityReasons: [matchedKeywords.length > 0 ? 'weak-purpose' : 'unmatched'],
    }
  }

  const named = first.rule.subdir
  const evidence = contentEvidence(named, snippet, /\.(?:xlsx?|csv)$/iu.test(baseName))
  // 讲义中的“课堂/要求/提交”等教学用语不足以推翻明确的文件名用途；作业只在没有明确文件名时作为正文候选。
  if (named !== '作业') evidence.delete('作业')
  // 旧规则中的书籍章节、扩展名等仅适用于文件名，不可充当正文依据。
  if (!evidence.has(named)) {
    const term = RULES.filter(rule => rule.subdir === named && rule.subdir !== '书籍' && rule.keyword !== 'ppt')
      .map(rule => matchKeyword(rule.keyword, named === '作业' ? educationSnippet : loweredSnippet)).find(Boolean)
    if (term) evidence.set(named, [term])
    else if (named === '书籍' && /\bisbn\b|出版社|出版发行/iu.test(snippet)) evidence.set(named, ['出版信息'])
  }
  if (literalBodyKeywords.length >= 2 && new Set(literalBody.map(entry => entry.rule.subdir)).size === 1) {
    evidence.set(literalBody[0]!.rule.subdir, literalBodyKeywords)
  }
  const others = [...evidence.keys()].filter(leaf => leaf !== named)
  if (others.length) {
    const keywords = [...new Set([...matchedKeywords, ...evidence.values()].flat())]
    const reason = (first.supportsPurpose ? '文件名' : '正文关键词') + '指向「' + named + '」，正文线索指向「' + others.join('、') + '」，两者冲突，需复核'
    return {
      contentReview: { named, reason, conflict: true }, isAmbiguous: true,
      ambiguityReasons: ['rule-conflict'],
      matchedKeywords: keywords, matchedSubdirs: [...new Set([...matchedSubdirs, ...others])],
      classification: { subdir: UNCLASSIFIED, topic: null, keywords, snippet, confidenceTier: 'low', reason },
    }
  }

  // D-01：缺少额外的正文支持不等于冲突；保留文件名候选，由统一入口按“正文可读且无冲突”给中档。
  const terms = independentKeywords(named, evidence.get(named) ?? [])
  const useStrongBody = isDocument && matchedSubdirs.length === 1 && terms.length >= 2
  const keywords = useStrongBody ? terms : [...new Set([first.keyword, ...terms])]
  const classification: Classification = {
    subdir: first.rule.subdir,
    topic: first.rule.subdir,
    keywords,
    snippet,
    confidenceTier: useStrongBody ? 'high' : 'medium',
    reason: `${useStrongBody ? '正文' : terms.length ? '文件名与正文' : first.source}包含「${keywords.join('、')}」，按用途归入「${first.rule.subdir}」${
      snippet === '' && snippetNote !== null ? `；${snippetNote}` : ''
    }`,
  }

  const reasons: AmbiguityReason[] = []
  // 只把文件名自身的多个明确候选视为冲突；正文里零散命中另一个规则词不足以推翻已明确的文件名用途。
  const nameSubdirs = [...new Set(matched.filter(entry => entry.source !== '正文').map(entry => entry.rule.subdir))]
  if (nameSubdirs.length > 1) reasons.push('rule-conflict')
  if (!useStrongBody && ((!isDocument && snippet === '') || nameSubdirs.length > 1)) {
    reasons.push('medium-confidence')
  }

  return {
    classification,
    matchedSubdirs,
    matchedKeywords: useStrongBody ? [...new Set([...matchedKeywords, ...terms])] : matchedKeywords,
    isAmbiguous: reasons.length > 0,
    ambiguityReasons: reasons,
    ruleSource: useStrongBody && literalBody.some(({ rule }) => rule.source !== first.rule.source)
      ? 'mixed' : first.rule.source,
  }
}

/** 规则匹配分析（纯函数、零 IO）：供规则分类与歧义闸门共用，避免规则出现两套实现。 */
export function analyzeRuleMatches(
  file: ScannedFile,
  snippet = '',
  snippetNote: string | null = null,
): RuleMatchAnalysis {
  return judge(file, snippet, snippetNote)
}

const TYPE_FALLBACK_LEAVES: Partial<Record<FileType, string>> = {
  image: '图片',
  archive: '压缩包',
  video: '视频',
}

/** 媒体文件没有正文输入，文件名规则给出唯一候选时仍走常规分类。 */
export function typeFallbackLeaf(file: ScannedFile): string | undefined {
  const leaf = TYPE_FALLBACK_LEAVES[file.fileType]
  return leaf && analyzeRuleMatches(file).matchedSubdirs.length !== 1 ? leaf : undefined
}

/** 本地规则分类器；证据不足时由服务层请求本机模型。 */
export class RuleBasedAdapter implements ModelAdapter {
  readonly name = 'rule-based-v3'

  classify(file: ScannedFile, snippet = '', snippetNote: string | null = null): Classification {
    return judge(file, snippet, snippetNote).classification
  }
}

/** 未归类分组名，服务层与 UI 共用同一常量。 */
export const UNCLASSIFIED_GROUP = UNCLASSIFIED

/**
 * 依据分类结果计算建议目标的绝对路径。
 * 目标路径仍要经过 BR-04/BR-05/BR-06 校验后才可写库（由服务层负责）。
 */
export function resolveTargetPath(scopeRoot: string, classification: Classification): string {
  const separator = scopeRoot.includes('\\') ? '\\' : '/'
  const trimmed = scopeRoot.replace(/[\\/]+$/, '')
  return `${trimmed}${separator}${classification.subdir}`
}

/** 文件类型是否在任务的 includeTypes 允许集合内（FR-02）。 */
export function isIncludedType(fileType: FileType, includeTypes: readonly FileType[]): boolean {
  return includeTypes.includes(fileType)
}
