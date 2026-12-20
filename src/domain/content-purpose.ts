import { PURPOSE_NAMES, titlePurposes } from './category-catalog.ts'

// FR-06：每列是一组独立证据。同义词或重复出现的同一线索只计一次。
const fields: Record<string, string[][]> = {
  财务报表: [['资产总计', '资产合计', '总资产', '资产'], ['负债合计', '负债总额', '总负债', '负债'], ['营业收入'], ['净利润'], ['所有者权益'], ['现金流量', '现金流']],
  演出安排: [['节目', '曲目'], ['演员', '表演者'], ['舞台', '剧场'], ['彩排', '排练'], ['主持人'], ['出场顺序']],
  求职材料: [['教育经历', '教育背景'], ['工作经历', '实习经历'], ['求职意向'], ['个人技能', '专业技能'], ['自我评价']],
  医学检验: [['检验项目', '检测项目'], ['参考范围', '参考区间'], ['检测结果', '检验结果'], ['标本类型', '样本类型']],
  会议纪要: [['参会人员', '与会人员', '出席人员', '参会人', '与会者'], ['会议时间', '会议地点'], ['议题', '会议主题'], ['会议决议', '会议决定', '会议结论', '决议事项', '会议确定', '会议讨论']],
  合同协议: [['甲方'], ['乙方'], ['违约责任'], ['合同期限', '合同生效']],
  票据: [['发票号码', '发票代码'], ['开票日期'], ['价税合计'], ['纳税人识别号']],
  实验报告: [['实验目的'], ['实验器材', '实验仪器'], ['实验步骤', '实验过程', '测量过程', '数据测量'], ['实验结果', '实验结论']],
  考试资料: [['单项选择题', '多项选择题', '单选题', '多选题', '选择题'], ['填空题'], ['判断题'], ['简答题'], ['论述题'], ['解答题'], ['满分']],
  工作成果: [['本周完成', '本月完成', '本周工作成果', '本周工作回顾', '已完成工作'], ['下周计划', '下周工作', '下月计划'], ['工作成效']],
  工作要求: [['计划完成时间', '计划起止时间'], ['计划目标', '工作目标'], ['拟开展事项', '计划任务']],
  项目任务: [['项目里程碑', '里程碑计划'], ['项目排期', '项目起止时间'], ['项目资源计划', '项目资源分配']],
  项目成果: [['已完成里程碑', '实际进度', '项目完成率'], ['交付清单', '交付成果', '交付物'], ['验收结论', '验收结果']],
  行程计划: [['出差人员'], ['出差事由'], ['出差地点'], ['出差时间']],
  薪酬明细: [['基本工资'], ['应发工资', '应发合计'], ['实发工资', '实发合计'], ['绩效工资']],
  软件测试: [['用例编号', '测试编号'], ['前置条件'], ['预期结果'], ['实际结果']],
  采购订单: [['采购订单号', '采购单号', '订单编号'], ['供应商', '供货商', '供货单位'], ['交货日期', '交付日期', '到货日期'], ['采购数量', '订购数量']],
  成绩单: [['学号', '行政班', '学生编号'], ['总评成绩', '期末成绩', '平时成绩', '考试成绩', '综合成绩', '课程成绩'], ['成绩状态', '成绩等级', '绩点']],
  作业: [
    ['题目', '要求', '任选', '请选', '请根据', '请阅读', '请从', '请完成'],
    ['提交', '上传', '交到', '交至', '交付', '截止', '提交物'],
    ['课程', '课堂', '上课', '课前', '课后', '习题', '练习', '同学', '老师', '教师', '教学'],
  ],
}

/** D-01：模型、规则和历史核验都按独立线索计数。 */
export function independentKeywords(leaf: string, terms: readonly string[]): string[] {
  const unique = [...new Set(terms)]
  const groups = fields[leaf] ?? []
  const seen = new Set<string>()
  return unique.filter(term => {
    if (unique.some(other => other !== term && other.includes(term))) return false
    const key = PURPOSE_NAMES.get(term) ?? groups.find(group => group.includes(term))?.[0] ?? term
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** FR-06：保留实际命中的字段，独立标题可以提示冲突，但不能单独升档。 */
export function contentEvidence(named: string, snippet: string, spreadsheet: boolean): Map<string, string[]> {
  const candidates = new Map<string, string[]>()
  const text = snippet.normalize('NFKC').trim().replace(/^#+\s*/u, '').toLowerCase()
  if (!text) return candidates
  const mentions = titlePurposes(text)
  for (const [leaf, groups] of Object.entries(fields)) {
    // 周报的“下周计划”是常见栏目，本栏单独出现不能证明是周报。
    if (leaf === '工作成果' && !mentions.has(leaf) && !groups[0]!.some(term => text.includes(term))) continue
    // 通用的要求与提交时间也常见于采购、审批等文件。
    if (leaf === '作业' && named !== leaf && !/(?:课程|课堂|课前|课后|上课|习题|练习|同学|老师|教师|教学|作业提交|提交作业)/u.test(text)) continue
    // 报表名称中的资产和负债不构成两项独立字段。
    const fieldText = leaf === '财务报表' ? text.replaceAll('资产负债表', ' ') : text
    const hits = groups.map(group => group.find(term => fieldText.includes(term))).filter((term): term is string => !!term)
    const mention = mentions.get(leaf)
    const extraHit = hits.find(term => !mention?.includes(term) && PURPOSE_NAMES.get(term) !== leaf)
    if (hits.length >= 2) candidates.set(leaf, hits)
    else if (mention && extraHit) candidates.set(leaf, [mention, extraHit])
    else if (named === leaf && hits.length) candidates.set(leaf, hits)
  }
  // Excel 抽取器将工作表名和各列表头用空格连接。
  for (const [leaf, term] of mentions) {
    if (candidates.has(leaf)) continue
    if (named === leaf) candidates.set(leaf, [term])
    if (!text.startsWith(term)) continue
    const rest = text.slice(term.length)
    if ((/^\s*[:\r\n]/u.test(rest) || spreadsheet && /^\s/u.test(rest)) && rest.trim().length >= 6) {
      candidates.set(leaf, [term])
    }
  }
  return candidates
}
