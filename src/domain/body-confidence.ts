import { titlePurposes } from './category-catalog.ts'
import { LEAF_TOPICS } from './category-topics.ts'
import { CLASSIFICATION_SUBDIRS, UNCLASSIFIED_GROUP } from './classify.ts'
import { protectDocumentReferences } from './reference-text.ts'
import type { ConfidenceEvidence, ConfidenceExcerpt, ConfidenceTier } from './types.ts'

type Pattern = readonly [label: string, expression: RegExp, kindEvidence?: boolean]

// D-01：每个模式最多计一组。表头、标题和实际填值分开核验。
const patterns: Record<string, readonly Pattern[]> = {
  通知公告: [
    ['生效的安排变更', /(?:开放时段|开放时间|开放安排|服务时间)[^。；\r\n]{0,24}(?:调整为|改为|变更为|恢复为)[^。；\r\n]{2,45}/u, true],
    ['停止接待时间', /(?:[上下]午)?[一二三四五六七八九十零〇两\d:：点分时]{1,12}(?:起|后)?停止接待[^。；\r\n]{0,18}/u, true],
    ['预约人员须办理的事项', /已预约[^。；\r\n]{0,32}(?:请|须|需)[^。；\r\n]{2,35}/u],
    ['公告发布或通知事项', /(?:现将[^。；\r\n]{2,50}通知如下|特此公告|特此通知)/u, true],
  ],
  实验报告: [
    ['实际实验过程', /(?:实验过程|实验步骤|测量过程)[ \t]*[:：]?[ \t\n]*(?:采用|使用|将|通过|记录)[^。；\r\n]{3,60}/u],
    ['实测结果', /(?:实测值|实测结果|实验结果|测得|实际测量值)[ \t:：\n]*(?:为\s*)?[+−-]?\d+(?:[.．]\d+)?\s*(?:±\s*\d+(?:[.．]\d+)?\s*)?(?:kg(?:·m²)?|mV|mm|cm|Hz|N|℃|°C|ms|s|%|牛顿|千克|毫米|秒)(?![A-Za-z])/iu, true],
    ['明确的实验结论', /实验结论[：:\s]*(?:实测|实验结果|测量结果|结果表明)[^。；\r\n]{4,65}/u, true],
  ],
  采购订单: [
    ['供应商字段', /(?:供应商|供货商)[ \t:：]+[^\s，。；：]{2,24}/u],
    ['交货日期字段', /交货日期[ \t:：]*\d{1,4}(?:[-年/.月]\d{1,2}){1,2}日?/u, true],
    ['订单编号字段', /(?:采购单号|订单编号)[ \t:：]+[A-Z0-9][A-Z0-9-]{2,25}/iu, true],
  ],
  成绩单: [
    ['学生身份栏', /(?:学号|学生编号)(?=\s|[：:])/u],
    ['成绩评定栏', /(?:总评成绩|期末成绩)(?=\s|[：:])/u, true],
    ['成绩状态栏', /成绩状态(?=\s|[：:])/u],
  ],
  财务报表: [
    ['资产字段', /(?:资产总计|资产合计|总资产)(?:\s*[:：]|(?=\s))/u],
    ['负债字段', /(?:负债合计|负债总额|总负债)(?:\s*[:：]|(?=\s))/u, true],
    ['利润字段', /(?:营业收入|净利润)(?:\s*[:：]|(?=\s|$))/u],
  ],
  演出安排: [
    ['演出现场安排', /(?:演员|表演者)[^。；\r\n]{0,18}(?:登台|到达舞台|彩排|排练)/u, true],
    ['节目安排', /(?:主持人[^。；\r\n]{0,14}节目单|演出顺序|出场顺序)/u],
  ],
  求职材料: [
    ['明确的求职岗位', /求职意向[ \t：:]+(?:应聘|求职岗位为|意向岗位为)[^\r\n_＿。；]{2,32}/u, true],
    ['教育经历栏目', /教育经历(?=\s|[、，：:])/u],
    ['工作经历栏目', /(?:工作经历|实习经历)(?=\s|[、，：:])/u],
    ['求职岗位或意向', /求职意向(?=\s|[、，：:]|$)/u, true],
  ],
  文献: [
    ['文献出版信息', /(?:发表于|刊登于)《[^》\r\n]{2,24}》/u, true],
    ['文献引用标识', /\bDOI\s*[：:]?\s*10\.\d{4,9}\/[\w./-]+/iu, true],
  ],
}

const specificPatterns: Record<string, Pattern> = {
  文献: ['引用文献的表述', /(?:参考文献|论文)[^。；\r\n]{0,18}(?:引用|发表于|期刊)|(?:引用|参阅)[^。；\r\n]{0,18}(?:参考文献|论文)/u],
  书籍: ['出版物编号', /\bISBN\s*[-:]?\s*(?:\d[-\s]*){10,13}/iu],
  作业: ['课程任务或提交要求', /(?:课程|课后|课堂)作业|(?:提交|上传|完成)[^。；\r\n]{0,12}(?:课程作业|课后作业|习题)|(?:课程作业|课后作业|习题)[^。；\r\n]{0,15}(?:提交|上传|完成)/u],
  合同协议: ['合同条款', /合同期限|合同生效|双方约定|违约责任/u],
  技术文档: ['技术说明用语', /技术文档(?:已确认|包括|说明)|(?:接口|部署)说明[：:]/u],
  会议纪要: ['会议议定事项', /参会人员|会议讨论|会议确定|会议决议/u],
  票据: ['票据字段', /发票号码|开票日期|价税合计|纳税人识别号/u],
}

const experimentTemplate = /(?:请填写|此处填写|待填写|填写示例|\[\s*待填\s*\]|实验结果[：: \t]*[_＿]{2,}|实验结果[：:][ \t]*(?=\r?\n|$)|代入数据.{0,10}计算结果|数据处理与计算部分)/u

function matchExcerpt(snapshot: string, [label, expression, kindEvidence = false]: Pattern): ConfidenceExcerpt | undefined {
  const match = [...snapshot.matchAll(new RegExp(expression.source, expression.flags + 'g'))].find(m => !m[0].includes('\0'))
  if (!match) return
  return { label, start: match.index, end: match.index + match[0].length, text: match[0], kindEvidence }
}

function usefulMatches(snapshot: string, leaf: string): ConfidenceExcerpt[] {
  const matches: ConfidenceExcerpt[] = []
  for (const pattern of patterns[leaf] ?? []) {
    const excerpt = matchExcerpt(snapshot, pattern)
    if (excerpt && matches.every(other => excerpt.start >= other.end || excerpt.end <= other.start)) matches.push(excerpt)
  }
  return matches
}

/** 沿工作表的列位置核对真实成绩，只引用数值，避免把其他列的信息带入引文。 */
function filledScore(snapshot: string): ConfidenceExcerpt | undefined {
  let gradeColumn = -1
  const rows = snapshot.matchAll(/[^\r\n]+/gu)
  for (const row of rows) {
    let offset = row.index
    const cells = row[0].split('\t').map(text => {
      const cell = { text: text.trim(), start: offset + text.length - text.trimStart().length }
      offset += text.length + 1
      return cell
    })
    if (gradeColumn < 0) {
      gradeColumn = cells.findIndex(cell => /^(?:总评成绩|期末成绩)$/u.test(cell.text))
      continue
    }
    const grade = cells[gradeColumn]
    if (!grade || !/^\d{1,3}(?:\.\d+)?$/u.test(grade.text) || Number(grade.text) > 100 ||
      cells.filter(cell => cell.text).length < 2) continue
    return { label: '成绩栏已实填', start: grade.start, end: grade.start + grade.text.length, text: grade.text, kindEvidence: true }
  }
}

export function uniqueBodyPurpose(snapshot: string): string | undefined {
  const { text } = protectDocumentReferences(snapshot)
  const matches = Object.keys(patterns).filter(leaf => {
    const groups = usefulMatches(text, leaf)
    return groups.length >= 2 && groups.some(group => group.kindEvidence)
  })
  return matches.length === 1 ? matches[0] : undefined
}

/** 统一定档。候选来自分类器，此处只用保存的正文及可核验状态。 */
export function assessBodyConfidence(input: {
  leaf: string
  snapshot: string
  fileType: string
  modelReason?: string | null
  trigger?: { kind: 'conflict' | 'template'; quote: string }
  fromModel?: boolean
  titleMatch?: { leaf: string; clue: string }
}): { tier: ConfidenceTier; evidence: ConfidenceEvidence } {
  const { leaf, snapshot, fileType, modelReason = null, trigger } = input
  const result = (tier: ConfidenceTier, code: ConfidenceEvidence['code'], source: ConfidenceEvidence['source'],
    ruleReason: string, excerpts: ConfidenceExcerpt[] = []): { tier: ConfidenceTier; evidence: ConfidenceEvidence } =>
    ({ tier, evidence: { code, source, snapshot, excerpts, ruleReason, modelReason } })
  const candidateSource = input.fromModel ? 'modelReason' : 'fileName'
  const { text, referenceOnly } = protectDocumentReferences(snapshot)
  if (referenceOnly) return result('low', 'referenceOnly', 'body', '识别为文件清单或索引，引用条目不用于判断文件自身的用途')
  if (!snapshot.trim()) return fileType === 'document'
    ? result('low', 'unreadable', 'body', '未取得可用正文')
    : result('low', 'unsupported', candidateSource, '保留用途候选，缺少正文支持')

  const observed = new Map(Object.keys(patterns).map(category => [category, usefulMatches(text, category)]))
  const conflicting = [...observed].find(([category, matches]) => category !== leaf &&
    matches.length >= 2 && matches.some(match => match.kindEvidence))
  const confirmsTrigger = conflicting && trigger?.kind === 'conflict' && text.includes(trigger.quote) &&
    conflicting[1].some(excerpt => trigger.quote.includes(excerpt.text))
  if (conflicting && (leaf !== '未归类' || confirmsTrigger)) {
    return result('low', 'conflict', 'body', `正文用途指向「${conflicting[0]}」，与候选冲突`, conflicting[1])
  }
  const matches = observed.get(leaf) ?? []
  const score = leaf === '成绩单' ? filledScore(text) : undefined
  if (score) matches.push(score)
  const experimental = leaf === '实验报告' ||
    (leaf === '未归类' && /实验(?:过程|步骤|数据|结果)|测量不确定度/u.test(text))
  if (experimental && !matches.some(match => match.kindEvidence)) {
    const placeholder = matchExcerpt(text, ['模板占位或填写要求', experimentTemplate])
    if (placeholder) return result('low', 'template', 'body', '正文有模板填写要求，未核验到实填结果', [placeholder])
  }
  // 模型给出位置提示之后，仍须命中本机识别的占位文本或冲突证据。
  if (trigger?.kind === 'template' && text.includes(trigger.quote) && experimentTemplate.test(trigger.quote) &&
    !matches.some(match => match.kindEvidence)) {
    const start = text.indexOf(trigger.quote)
    return result('low', 'modelReview', 'body', '已核验模型提示的模板占位', [
      { label: '模型提示的占位引文', start, end: start + trigger.quote.length, text: trigger.quote, kindEvidence: false },
    ])
  }
  function fromBody(excerpts: ConfidenceExcerpt[], reason: string, independentlySupports: boolean) {
    const title = input.titleMatch
    if (independentlySupports && title?.leaf === leaf && leaf !== UNCLASSIFIED_GROUP &&
      (CLASSIFICATION_SUBDIRS.has(leaf) || LEAF_TOPICS.has(leaf))) {
      const high = result('high', 'nameAndBody', 'body', '文件名与正文分别支持同一白名单小类', excerpts)
      high.evidence.fileNameClue = title.clue
      return high
    }
    return result('medium', 'limitedBody', 'body', reason, excerpts)
  }
  if (matches.length) {
    const independent = leaf === '成绩单' ? Boolean(score)
      : leaf === '求职材料' ? matches.some(match => match.label === '明确的求职岗位')
      : matches.some(match => match.text !== input.titleMatch?.clue)
    return fromBody(matches, '正文有用途线索，未满足文件名与正文相互印证的条件', independent)
  }
  const special = specificPatterns[leaf] && matchExcerpt(text, specificPatterns[leaf])
  if (special) return fromBody([special], '正文有一组具体用途线索', special.text !== input.titleMatch?.clue)

  // 适用于新小类的明确用途声明，限定完整边界。
  for (const match of text.matchAll(/(?:本文档|本文件|本次文件)(?:用于|为)[ \t]*([^，。；\r\n]{2,24})(?=[，。；\r\n]|$)/gu)) {
    if (match[0].includes('\0') || match[1]!.trim() !== leaf || leaf === '未归类') continue
    return fromBody([
      { label: '正文用途声明', start: match.index, end: match.index + match[0].length, text: match[0], kindEvidence: false },
    ], '正文明确声明文档用途', true)
  }
  // 未配置高档判据的类别只接受正文明确写出的文种，泛主题词不能升档。
  for (const match of text.matchAll(/(?:^|[\n。；])\s*(?:#{1,6}\s*)?([^\n：:。；]{2,28})(?=[:：\n]|$)/gu)) {
    if (match[0].includes('\0')) continue
    const title = match[1]!.trim()
    if (leaf === UNCLASSIFIED_GROUP || (title !== leaf && titlePurposes(title).get(leaf) !== title.toLowerCase())) continue
    const start = match.index + match[0].indexOf(title)
    return result('medium', 'limitedBody', 'body', '正文标题明确标明用途，缺少额外文种证据', [
      { label: '正文用途标题', start, end: start + title.length, text: title, kindEvidence: false },
    ])
  }
  return result('low', 'unsupported', candidateSource, '正文没有可定位的用途线索，保留候选供复核')
}
