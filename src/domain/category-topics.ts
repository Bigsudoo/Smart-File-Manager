import { join, parse } from 'node:path'
import { EXTRA_TOPICS, PURPOSES, PURPOSE_NAMES } from './category-catalog.ts'
import { CLASSIFICATION_SUBDIRS, lacksDocumentEvidence, UNCLASSIFIED_GROUP, type Classification } from './classify.ts'
import type { CategoryGrouping } from './model.ts'
import type { ScannedFile } from './types.ts'

export const OTHER_TOPIC = '其他资料'
export const FOLDED_PRESET_SUBDIRS = new Set([...CLASSIFICATION_SUBDIRS].map((subdir) => subdir.toLowerCase()))

const CATEGORY_LEAF_ALIASES = new Map<string, string>([
  ['申请', '申请材料'],
  ['加工合同', '合同'],
  ['租赁合同', '合同'],
  ['借用协议', '合同'],
  ['使用协议', '合同'],
  ['代售协议', '合同'],
  ['定制协议', '合同'],
  ['拍摄协议', '合同'],
  ['配送协议', '合同'],
  ['运输协议', '合同'],
  ['巡检协议', '合同'],
  ['借展确认', '合同'],
  ['票据报销', '票据'],
  ['报销单', '票据'],
  ['交通票据', '票据'],
  ['费用记录', '票据'],
  ['支出记录', '票据'],
  ['报销凭证', '票据'],
  ['教学课件', '课件'],
  ['教学讲义', '课件'],
  ['课程课件', '课件'],
  ['教学文档', '课件'],
  ['教学材料', '课件'],
  ['会议记录', '会议纪要'],
  ['会议议程', '会议纪要'],
  ['会议讨论记录', '会议纪要'],
  ['会议纪要记录', '会议纪要'],
  ['实验记录', '实验报告'],
  ['课程作业', '作业'],
  ['作业提交', '作业'],
  ['课后作业', '作业'],
  ['作业上传', '作业'],
  ['作业任务', '作业'],
  ['作业任务书', '作业'],
])

/** FR-06：将已校验的小类名称按固定别名归一。 */
export function canonicalLeaf(leaf: string): string
export function canonicalLeaf(leaf: string | null): string | null
export function canonicalLeaf(leaf: string | null): string | null {
  if (leaf === null) return null
  const normalized = leaf.normalize('NFKC').trim().toLowerCase()
  return CATEGORY_LEAF_ALIASES.get(normalized) ?? PURPOSE_NAMES.get(normalized) ?? leaf
}

export const CATEGORY_TOPICS = [
  '规章制度', '教学相关', '学术科研', '系统与技术', '申请与证明', '文书档案',
  ...(Object.keys(EXTRA_TOPICS) as (keyof typeof EXTRA_TOPICS)[]), OTHER_TOPIC, UNCLASSIFIED_GROUP,
] as const

export type CategoryTopic = (typeof CATEGORY_TOPICS)[number]

/** FR-06：每组词描述一种用途，从文件名和模型理由中核对。 */
export const LEAF_EVIDENCE: ReadonlyMap<string, readonly string[]> = new Map([
  ['实验报告', ['实验', '试验', '测量', '数据', '报告', '重复性', '读数']],
  ['技术文档', ['说明', '手册', '指南', '部署', '接口', '配置', '日志', '容器启动', '切换窗口', '存储读写', '客户端刷新', '系统运行']],
  ['通知公告', ['通知', '公告', '告示', '发布', '通告']],
  ['会议纪要', ['会议', '纪要', '碰头', '议定']],
  ['课件', ['课件', '讲义', '授课', '教案', '教学内容']],
  ['作业', ['作业', '习题', '练习', '题解', '提交要求', '课前上传']],
  ['合同', ['合同', '协议', '合约', '甲方', '乙方', '提供方为', '交付方为']],
  ['票据', ['票据', '发票', '收据', '报销', '车费', '交通费', '垫付款']],
  ['票据说明', ['费用凭证', '报销说明']],
  ['考试资料', ['考试', '试卷', '考题', '复习', '答题']],
  ['文献', ['论文', '文献', '期刊', '引用']],
  ['申请材料', ['申请', '证明', '表格']],
  ['物品管理', ['物品', '交接', '清点', '盘点']],
  ...PURPOSES.map(([, leaf, ...aliases]): [string, string[]] => [
    leaf, [leaf, ...aliases, ...(leaf === '营销推广' ? ['产品推广'] : [])],
  ]),
  ['报告', ['报告', '汇报', '评估', '调研']],
  ['笔记', ['笔记', '摘录', '随记', '心得']],
  ['教材与参考资料', ['教材', '参考书', '参考资料', '教科书']],
  ['教学管理', ['教学大纲', '课程表', '评分细则', '评价标准', '教学计划']],
  ['书籍', ['书籍', 'ISBN', '出版社', '出版发行', '专著']],
])

export const LEAF_TOPICS: ReadonlyMap<string, CategoryTopic> = new Map([
  ...PURPOSES.map(([topic, leaf]) => [leaf, topic] as [string, CategoryTopic]),
  ['会议纪要', '文书档案'],
  ['合同', '文书档案'],
  ['通知公告', '规章制度'],
  ['技术文档', '系统与技术'],
  ['课件', '教学相关'],
  ['作业', '教学相关'],
  ['实验报告', '学术科研'],
  ['文献', '学术科研'],
  ['书籍', '学术科研'],
  ['票据', '申请与证明'],
  ['申请材料', '申请与证明'],
  ['物品管理', '文书档案'],
  ['物品交接', '文书档案'],
  ['考试资料', '教学相关'],
  ['教材与参考资料', '教学相关'],
  ['教学管理', '教学相关'],
])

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

export function indexCategoryGroupings(groupings: readonly CategoryGrouping[], size: number): Map<number, CategoryGrouping | null> {
  const byIndex = new Map<number, CategoryGrouping | null>()
  for (const item of groupings) {
    if (Number.isInteger(item.categoryIndex) && item.categoryIndex >= 1 && item.categoryIndex <= size) {
      byIndex.set(item.categoryIndex, byIndex.has(item.categoryIndex) ? null : item)
    }
  }
  return byIndex
}

export function categoryTreeDegradation(tree?: {
  unplaced: ReadonlySet<string>
  unmatchedLeaves: ReadonlySet<string>
  usedFallback: boolean
}): string {
  const note = !tree || tree.unplaced.size > 0
    ? '部分文件的两级目录未通过校验，请查看分类依据'
    : tree.usedFallback ? '部分建议已复用历史分类或进入兜底目录' : ''
  const unmatched = tree?.unmatchedLeaves.size ?? 0
  return [note, unmatched ? `${unmatched} 个用途名称未能与输入对齐，已按其他资料处理` : ''].filter(Boolean).join('；')
}

export function isUsableCategoryLeaf(leaf: string | null): leaf is string {
  return Boolean(leaf) && leaf !== UNCLASSIFIED_GROUP && leaf !== OTHER_TOPIC
}

const PLACEHOLDER_LEAF = /^(?:附件|材料|文档|文件|合成文档|空白文档|未命名|扫描件|影印件|无意义|乱码|untitled|document|file|scan)$/iu
const BROAD_LEAF_ENDING = /(?:安排|记录|通知|文档|材料|事项|情况|测试|回收|管理|相关|碰头|\b(?:arrangements?|records?|notices?|documents?|materials?|tests?|management))$/iu

export function isBroadCategoryLeaf(leaf: string | null): boolean {
  if (!isUsableCategoryLeaf(leaf)) return false
  const name = leaf.normalize('NFKC').trim()
  if (FOLDED_PRESET_SUBDIRS.has(name.toLowerCase())) return false
  if ([...name].length <= 2 || PLACEHOLDER_LEAF.test(name)) return true
  let qualifier = name.replace(BROAD_LEAF_ENDING, '').trimEnd()
  if (qualifier === name) return false
  // 连续的泛词后缀也不能充当限定语（例如「安排记录」）。
  while (BROAD_LEAF_ENDING.test(qualifier)) {
    qualifier = qualifier.replace(BROAD_LEAF_ENDING, '').trimEnd()
  }
  return PLACEHOLDER_LEAF.test(qualifier) || !/\p{Script=Han}.*\p{Script=Han}/u.test(qualifier)
}

function categoryDirectoryCandidates(root: string, parent: string, leaf: string | null, allowPresetRoot: boolean): string[] {
  const parentDir = join(root, parent)
  if (parent === UNCLASSIFIED_GROUP) return [parentDir]
  const fallback = parent === OTHER_TOPIC ? parentDir : join(parentDir, OTHER_TOPIC)
  if (!isUsableCategoryLeaf(leaf) || leaf.toLowerCase() === parent.toLowerCase()) return [fallback]
  const nested = join(parentDir, leaf)
  if (allowPresetRoot && FOLDED_PRESET_SUBDIRS.has(leaf.toLowerCase())) return [join(root, leaf), nested, fallback]
  return [nested, fallback]
}

export async function chooseCategoryDirectory(
  root: string, parent: string, leaf: string | null, allowPresetRoot: boolean,
  checkDirectory: (path: string) => Promise<boolean>,
): Promise<string | undefined> {
  for (const candidate of categoryDirectoryCandidates(root, parent, leaf, allowPresetRoot)) {
    if (await checkDirectory(candidate)) return candidate
  }
}

export function needsCategoryReview(file: ScannedFile, classification: Classification): boolean {
  const leaf = classification.subdir.normalize('NFKC').replace(/[\s_.\p{Nd}\p{Pd}\p{Ps}\p{Pe}]+/gu, '')
  const snippet = /\p{L}/u.test(classification.snippet) ? classification.snippet : ''
  const numberedDocument = file.fileType === 'document' && !snippet && /^\p{Nd}+$/u.test(parse(file.absPath).name.trim())
  return file.size === 0 || numberedDocument || lacksDocumentEvidence(file, snippet) || !/\p{L}/u.test(leaf) ||
    PLACEHOLDER_LEAF.test(leaf)
}
