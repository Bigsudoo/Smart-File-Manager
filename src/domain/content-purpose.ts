import { titlePurposes } from './category-catalog.ts'

// FR-06：每列是一组独立证据。同义词或重复出现的同一线索只计一次。
const fields: Record<string, string[][]> = {
  财务报表: [['资产总计', '资产合计', '总资产'], ['负债合计', '负债总额', '总负债'], ['营业收入'], ['净利润'], ['所有者权益'], ['现金流量']],
  演出安排: [['节目', '曲目'], ['演员', '表演者'], ['舞台', '剧场'], ['彩排', '排练'], ['主持人'], ['出场顺序']],
  求职简历: [['教育经历', '教育背景'], ['工作经历', '实习经历'], ['求职意向'], ['个人技能', '专业技能'], ['自我评价']],
  医学检验: [['检验项目', '检测项目'], ['参考范围', '参考区间'], ['检测结果', '检验结果'], ['标本类型', '样本类型']],
  会议纪要: [['参会人员', '与会人员', '出席人员'], ['会议时间', '会议地点'], ['议题', '会议主题'], ['会议决议', '会议决定']],
  合同: [['甲方'], ['乙方'], ['违约责任'], ['合同期限', '合同生效']],
  票据: [['发票号码', '发票代码'], ['开票日期'], ['价税合计'], ['纳税人识别号']],
  实验报告: [['实验目的'], ['实验器材', '实验仪器'], ['实验步骤', '实验过程'], ['实验结果', '实验结论']],
  考试资料: [['单选题', '选择题'], ['填空题'], ['判断题'], ['简答题'], ['满分']],
  工作周报: [['本周完成', '本周工作'], ['下周计划', '下周工作']],
  差旅行程: [['出差人员'], ['出差事由'], ['出差地点'], ['出差时间']],
  薪酬明细: [['基本工资'], ['应发工资', '应发合计'], ['实发工资', '实发合计'], ['绩效工资']],
  软件测试: [['用例编号', '测试编号'], ['前置条件'], ['预期结果'], ['实际结果']],
  采购订单: [['采购单号', '订单编号'], ['供货商', '供应商'], ['交货日期'], ['采购数量']],
}

/** 单个词、原类别未命中、多个用途并列均不足以推翻文件名。 */
export function conflictingPurpose(named: string, snippet: string): string | undefined {
  const text = snippet.normalize('NFKC')
  const mentions = titlePurposes(text)
  const candidates = new Set<string>()
  for (const [leaf, groups] of Object.entries(fields)) {
    const hits = groups.filter(group => group.some(term => text.includes(term))).length
    if (hits >= 2 || (hits && mentions.has(leaf))) candidates.add(leaf)
  }
  // 其他预设用途只在正文开头有清晰的独立标题时作为强线索。
  const heading = text.split(/[:：\r\n]/u, 1)[0]!.replace(/^\s*#+\s*/u, '').trim()
  for (const [leaf, term] of mentions) {
    if (heading.toLowerCase() === term && text.slice(text.indexOf(heading) + heading.length + 1).trim().length >= 6) candidates.add(leaf)
  }
  return candidates.size === 1 && !candidates.has(named) ? [...candidates][0] : undefined
}
