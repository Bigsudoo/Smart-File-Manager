/**
 * 规则匹配分析与歧义闸门（零 IO、纯函数）。
 *
 * 依据：D-01 置信档、BR-24 默认勾选、ADR-005 模型只做语义。
 * 口径：单一正文关键词、未命中和规则冲突都进入模型复核。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PURPOSES, titlePurposes } from '../src/domain/category-catalog.ts'
import { fields } from '../src/domain/content-purpose.ts'
import { assessBodyConfidence, uniqueBodyPurpose } from '../src/domain/body-confidence.ts'
import { correctModelTopic } from '../src/domain/category-confidence.ts'
import { canonicalLeaf, isBroadCategoryLeaf, isConcreteTopic, LEAF_EVIDENCE, LEAF_TOPICS } from '../src/domain/category-topics.ts'
import { CLASSIFICATION_SUBDIRS, RuleBasedAdapter, UNCLASSIFIED_GROUP, analyzeRuleMatches } from '../src/domain/classify.ts'
import type { FileType, ScannedFile } from '../src/domain/types.ts'

function file(name: string, fileType: FileType = 'document'): ScannedFile {
  return {
    absPath: `D:\\课程资料\\${name}`,
    relPath: name,
    size: 10,
    mtimeMs: 0,
    fileType,
  }
}

describe('文件名与模型理由的小类证据（FR-06）', () => {
  it('为每个预设小类提供词表，通用词不能单独作为证据', () => {
    for (const subdir of CLASSIFICATION_SUBDIRS) {
      if (subdir !== UNCLASSIFIED_GROUP) assert.ok(LEAF_EVIDENCE.get(subdir)?.length)
    }
    const banned = new Set(['记录', '文件', '材料', '文档', '管理'])
    for (const terms of LEAF_EVIDENCE.values()) assert.ok(terms.every((term) => !banned.has(term)))
  })

  it('A：大类误填走大类修正，有唯一标题用途时补全小类', () => {
    assert.deepEqual(correctModelTopic('申请材料-共享工作室使用申请.docx', '申请与证明'), {
      topic: '申请与证明', leaf: '申请材料',
    })
    assert.deepEqual(correctModelTopic('交接.txt', '文书档案'), { topic: '文书档案', leaf: null })
    assert.equal(correctModelTopic('一层大厅周五起.md', '通知公告'), undefined)
  })

  it('申请别名归一为申请材料，泛词仍按目录规则处理', () => {
    assert.equal(canonicalLeaf('申请'), '申请材料')
    assert.equal(isBroadCategoryLeaf(canonicalLeaf('申请')), false)
    assert.equal(isBroadCategoryLeaf(canonicalLeaf('记录')), true)
  })
})

describe('歧义判定：analyzeRuleMatches', () => {
  it('FR-06：合同协议是标准小类，具体用途名称不作为白名单别名', () => {
    assert.equal(canonicalLeaf('合同'), '合同协议')
    for (const name of ['服务协议', '设备巡检服务协议', '维保服务协议', '教学讲义', '作业任务', '会议讨论记录', '报销凭证', '报价单', '采购订单', '合同模板']) {
      assert.equal(canonicalLeaf(name), name)
    }
  })

  it('D-01：一组正文证据即可与文件名相互印证，重复标题、空表头和新小类均不能升档', () => {
    const classify = (leaf: string, snapshot: string, clue?: string) => assessBodyConfidence({
      leaf, snapshot, fileType: 'document', titleMatch: clue ? { leaf, clue } : undefined,
    })
    assert.equal(classify('采购订单', '供应商：甲辰公司', '采购订单').tier, 'high')
    assert.equal(classify('采购订单', '供应商：甲辰公司').tier, 'medium')
    assert.equal(classify('采购订单', '采购订单', '采购订单').tier, 'medium')
    assert.equal(classify('成绩单', '成绩单\n学号\t姓名\t总评成绩\t成绩状态', '成绩单').tier, 'medium')
    assert.equal(classify('成绩单', '成绩单\n学号\t姓名\t总评成绩\t成绩状态\nS03\t某同学\t74.0\t通过', '成绩单').tier, 'high')
    assert.equal(classify('设备安装表', '本文件为设备安装表。', '设备安装表').tier, 'medium')
  })

  it('D-01：模型理由与无法核验的原文触发不参与正文定档', () => {
    const snapshot = '机房安装记录。请填写设备编号。'
    const input = { leaf: '设备安装表', snapshot, fileType: 'document', fromModel: true,
      modelReason: '设备安装表，建议人工复核' }
    assert.equal(assessBodyConfidence(input).evidence.code, 'unsupported')
    assert.equal(assessBodyConfidence({ ...input, trigger: { kind: 'template', quote: '此处待填写' } }).evidence.code, 'unsupported')
    const verified = assessBodyConfidence({ ...input, trigger: { kind: 'template', quote: '请填写设备编号' } })
    assert.equal(verified.evidence.code, 'modelReview')
    assert.equal(verified.tier, 'low')
    assert.equal(verified.evidence.source, 'body')
    const [quote] = verified.evidence.excerpts
    assert.equal(snapshot.slice(quote!.start, quote!.end), quote!.text)
  })

  it('D-01：文件名明确且正文可读无冲突给中档，正文明确冲突给低档', () => {
    const titleMatch = { leaf: '采购订单', clue: '采购订单' }
    const readable = assessBodyConfidence({
      leaf: '采购订单', snapshot: '这是一段与采购无关但可以正常阅读的说明。', fileType: 'document', titleMatch,
    })
    assert.equal(readable.tier, 'medium')
    assert.equal(readable.evidence.code, 'limitedBody')
    assert.equal(readable.evidence.source, 'fileName')
    const conflict = assessBodyConfidence({
      leaf: '采购订单',
      snapshot: '学号：S01 总评成绩：88 成绩状态：合格',
      fileType: 'document', titleMatch,
    })
    assert.equal(conflict.tier, 'low')
    assert.equal(conflict.evidence.code, 'conflict')
  })

  it('D-01：通用通知线索可判中档，模型自拟新小类不能只凭正文标题升档', () => {
    const notice = assessBodyConfidence({
      leaf: '通知公告',
      snapshot: '某社区综合服务厅发布。自本周五起，一层大厅午间暂停窗口办理。',
      fileType: 'document',
    })
    assert.equal(notice.tier, 'medium')
    assert.equal(notice.evidence.code, 'limitedBody')
    const headingOnly = assessBodyConfidence({
      leaf: '生成与复现', snapshot: '# 生成与复现\n在 D:\\folio 运行：',
      fileType: 'document', fromModel: true,
    })
    assert.equal(headingOnly.tier, 'low')
    assert.equal(uniqueBodyPurpose('大学物理实验教学指导书 实验目的：熟悉仪器。实验仪器：秒表。'), undefined)
    assert.equal(uniqueBodyPurpose('实验步骤：使用量具记录四组读数。实验结果：测得 3.2 kg。'), '实验报告')
    assert.equal(uniqueBodyPurpose('实验过程：使用量具记录四组读数。实验结果：测得 3.2 kg。要求：独立完成并提交报告。课程：软件工程。'), '实验报告')
    const filledReport = assessBodyConfidence({
      leaf: '实验报告',
      snapshot: '实验过程：\n连接电路并记录读数。\n实验结果：\n电压保持不变。',
      fileType: 'document',
    })
    assert.equal(filledReport.tier, 'medium')
    assert.equal(filledReport.evidence.code, 'limitedBody')
    assert.equal(uniqueBodyPurpose(
      '本次用单摆估算当地的重力加速度。将细线长度设为八十厘米，摆角保持在五度以内，连续测量十个周期，再重复三次取均值。三次用时分别为十七点九秒、十八点零秒、十七点八秒，代入关系式得到九点八六米每二次方秒。结果与常用参考值接近，主要偏差来自计时起止的反应延迟。',
    ), '实验报告')
  })

  it('D-01：模型分类不依赖引文，失实引文不展示，明确冲突仍复核', () => {
    const leaf = '跨部门交接清单'
    const snapshot = '设备科与综合科确认于周五完成钥匙和资料交接。'
    const quote = '设备科与综合科确认于周五完成钥匙和资料交接'
    const good = assessBodyConfidence({
      leaf, snapshot, modelPurposeText: snapshot, fileType: 'document', fromModel: true, modelQuote: quote,
    })
    assert.equal(good.tier, 'medium')
    assert.equal(good.evidence.code, 'modelPurpose')
    assert.equal(good.evidence.excerpts[0]?.text, quote)
    const fabricated = assessBodyConfidence({
      leaf, snapshot, modelPurposeText: snapshot, fileType: 'document', fromModel: true, modelQuote: '设备科已经完成全部验收。',
    })
    assert.equal(fabricated.tier, 'medium')
    assert.deepEqual(fabricated.evidence.excerpts, [])
    const command = assessBodyConfidence({
      leaf, snapshot: '在 `D:\\folio` 运行：\n说明文字。', fileType: 'document', fromModel: true,
      modelQuote: '在 `D:\\folio` 运行：',
    })
    assert.equal(command.tier, 'low')
    const conflict = assessBodyConfidence({
      leaf: '采购订单',
      snapshot: '演出安排：演员提前到达舞台彩排，主持人核对节目单。',
      fileType: 'document', fromModel: true, modelQuote: '演员提前到达舞台彩排',
    })
    assert.equal(conflict.tier, 'low')
    assert.equal(conflict.evidence.code, 'conflict')
  })

  it('仅正文一项关键词不得定类，重复出现仍按一次命中处理', () => {
    const notice = file('内部通道封闭.md')
    for (const snippet of ['补交作业。', '作业完成后把作业放在桌上。']) {
      const result = analyzeRuleMatches(notice, snippet)
      assert.equal(result.classification.subdir, '未归类')
      assert.equal(result.classification.confidenceTier, 'medium')
      assert.deepEqual(result.matchedKeywords, ['作业'])
      assert.deepEqual(result.ambiguityReasons, ['weak-purpose'])
    }
  })

  it('两个正文关键词支持同一类别时保留高档，不受单词误命中限制', () => {
    const document = file('课堂展示材料.txt')
    const analysis = analyzeRuleMatches(document, '将论文与参考文献放入共享目录。')
    assert.equal(analysis.classification.subdir, '文献')
    assert.equal(analysis.classification.confidenceTier, 'high')
    assert.equal(analysis.isAmbiguous, false)
    assert.deepEqual(analysis.classification.keywords, ['论文', '文献'])
    const conflict = analyzeRuleMatches(document, '将论文、参考文献和作业放入共享目录。')
    assert.equal(conflict.isAmbiguous, true)
    assert.equal(conflict.classification.subdir, '未归类')
  })

  it('D-01：文件名和正文重复一个主题词只给中档，仍无需模型', () => {
    const analysis = analyzeRuleMatches(file('实验报告.docx'), '本次实验完成度较高')
    assert.equal(analysis.classification.subdir, '实验报告')
    assert.equal(analysis.classification.confidenceTier, 'medium')
    assert.equal(analysis.isAmbiguous, false)
    assert.deepEqual(analysis.ambiguityReasons, [])
  })

  it('D-01：同组字段只计一次，独立字段支持唯一用途才给高档，矛盾优先', () => {
    const classify = (text: string) => analyzeRuleMatches(file('采购订单.xlsx'), text).classification
    assert.equal(classify('供应商 供货商 供应商').confidenceTier, 'medium')
    assert.equal(classify('采购订单 采购单 订购单').confidenceTier, 'medium')
    const strong = classify('供应商 供货商 交货日期')
    assert.equal(strong.confidenceTier, 'high')
    assert.deepEqual(strong.keywords, ['供应商', '交货日期'])
    const finance = analyzeRuleMatches(file('财务报表.md'), '资产 负债 净利润').classification
    assert.equal(finance.subdir, '财务报表')
    assert.equal(finance.confidenceTier, 'high')
    for (const text of ['学号 总评成绩', '供应商 交货日期 学号 总评成绩', '库存台账 库位 期末余额 明细']) {
      assert.equal(classify(text).confidenceTier, 'low', text)
      assert.equal(classify(text).subdir, '未归类')
    }
    const filenameOnly = analyzeRuleMatches(file('采购订单.xlsx'), '一只小鸟落在窗台上')
    assert.equal(filenameOnly.classification.subdir, '采购订单')
    assert.equal(filenameOnly.classification.confidenceTier, 'medium')
    assert.equal(filenameOnly.isAmbiguous, false)
    assert.match(filenameOnly.classification.reason, /文件名/)
    const construction = analyzeRuleMatches(file('课程作业.txt'), '西侧通道因吊装作业临时封闭，请绕行。')
    assert.equal(construction.classification.confidenceTier, 'medium')
    assert.equal(construction.isAmbiguous, false)
  })

  it('办公材料的旧用途词统一归入四个小类，仍按独立正文线索定档', () => {
    for (const [name, text, leaf] of [
      ['周度工作报告.md', '本周完成联调验收，下周计划整理文档。', '工作成果'],
      ['工作计划表.md', '下周计划对接供应方，确定工作目标与计划完成时间。', '工作要求'],
      ['项目计划表.md', '项目里程碑和项目资源分配已明确。', '项目任务'],
      ['项目月度计划.md', '项目里程碑和项目资源分配已明确。', '项目任务'],
      ['项目进度和验收报告.xlsx', '实际进度已完成，验收结论为通过。', '项目成果'],
      ['项目任务清单.md', '项目里程碑和项目资源分配已明确。', '项目任务'],
      ['工作计划与任务清单.md', '工作目标和计划完成时间见下。', '工作要求'],
      ['工作周报和工作月报.md', '本周完成阶段任务，下周计划交付。', '工作成果'],
    ] as const) {
      const result = analyzeRuleMatches(file(name), text)
      assert.equal(result.classification.subdir, leaf)
      assert.equal(result.classification.confidenceTier, 'high')
    }
  })

  it('标题含主题词或泛用词时，不把材料的主题当作实际用途', () => {
    for (const name of ['课程论文封面.docx', '实验任务书.docx', '实验报告模板(1).doc', '校选题解.pdf']) {
      const result = analyzeRuleMatches(file(name))
      assert.equal(result.classification.subdir, '未归类')
      assert.equal(result.classification.confidenceTier, 'low')
      assert.deepEqual(result.ambiguityReasons, ['weak-purpose'])
    }
    assert.equal(analyzeRuleMatches(file('网络实验报告(1).docx')).isAmbiguous, false)
    assert.equal(analyzeRuleMatches(file('附件.txt'), '本次实验需要填写模板').isAmbiguous, true)
  })

  it('未命中任何规则：标记 unmatched', () => {
    const analysis = analyzeRuleMatches(file('苹果.txt'), '水果 营养')
    assert.equal(analysis.classification.subdir, '未归类')
    assert.equal(analysis.classification.confidenceTier, 'low')
    assert.equal(analysis.isAmbiguous, true)
    assert.deepEqual(analysis.ambiguityReasons, ['unmatched'])
  })

  it('文件名无章节或分册标记时，仍可用 ISBN 和出版信息识别书籍', () => {
    const chapter = file('近代转型.pdf')
    assert.equal(analyzeRuleMatches(chapter, '第三章 近代转型，上册').isAmbiguous, true)
    const book = analyzeRuleMatches(chapter, '作者 王明　历史出版社　ISBN 9781234567890')
    assert.equal(book.classification.subdir, '书籍')
    assert.equal(book.isAmbiguous, false)
  })

  for (const [name, keyword] of [
    ['第一节 文明图景.pdf', '第一节'], ['第五节 近代转型.pdf', '第五节'],
    ['第12章 盐业沿革.pdf', '第12章'], ['上册 数学分析.pdf', '上册'],
  ] as const) {
    it(`章节书籍：${name} 命中文件名证据 ${keyword}`, () => {
      const result = analyzeRuleMatches(file(name))
      assert.equal(result.classification.subdir, '书籍')
      assert.equal(result.classification.confidenceTier, 'medium')
      assert.deepEqual(result.matchedKeywords, [keyword])
      assert.deepEqual(result.classification.keywords, [keyword])
      assert.equal(result.isAmbiguous, false)
    })
  }

  it('章节书籍：正文或文件名中段的章节编号均不触发书籍规则', () => {
    const result = analyzeRuleMatches(file('提纲 第三章.pdf'), '第三章 相关读物选自下册。')
    assert.ok(!result.matchedSubdirs.includes('书籍'))
    assert.equal(result.isAmbiguous, true)
  })

  it('正文提及特定用途时不套用文件名规则，文件名有多个用途时仍送复核', () => {
    assert.equal(analyzeRuleMatches(file('附件.txt'), '见会议纪要').isAmbiguous, true)
    const conflict = analyzeRuleMatches(file('会议纪要及电子发票.docx'))
    assert.deepEqual(conflict.matchedSubdirs, ['会议纪要', '票据'])
    assert.ok(conflict.ambiguityReasons.includes('rule-conflict'))
  })

  it('保留实验报告的具体线索，普通报告不再作为规则小类', () => {
    const analysis = analyzeRuleMatches(file('实验报告.docx'), '')
    assert.deepEqual(analysis.matchedSubdirs, ['实验报告'])
    assert.equal(analysis.isAmbiguous, false)
    const mixed = analyzeRuleMatches(file('实验报告与项目报告.docx'))
    assert.deepEqual(mixed.matchedSubdirs, ['实验报告'])
    assert.ok(!mixed.ambiguityReasons.includes('rule-conflict'))
    assert.deepEqual(analyzeRuleMatches(file('年度工作报告.docx')).matchedSubdirs, [])
    assert.ok(!CLASSIFICATION_SUBDIRS.has('报告'))
  })

  it('正文为空的复习题、试卷和评价标准由本地规则给出建议', () => {
    for (const [name, category] of [
      ['第8章复习题（高等数学下）.pdf', '作业'],
      ['高等数学期末试卷.pdf', '考试资料'],
      ['学生综合素质评价标准.xls', '教学管理'],
    ]) {
      const analysis = analyzeRuleMatches(file(name!))
      assert.equal(analysis.classification.subdir, category)
      assert.equal(analysis.classification.confidenceTier, 'medium')
      assert.equal(analysis.isAmbiguous, false)
    }
  })

  it('置信不足且无正文证据：标记 medium-confidence', () => {
    const analysis = analyzeRuleMatches(file('课件.zip', 'archive'), '')
    assert.equal(analysis.classification.subdir, '课件')
    assert.equal(analysis.classification.confidenceTier, 'medium')
    assert.deepEqual(analysis.ambiguityReasons, ['medium-confidence'])
  })

  it('置信不足但有正文证据且单候选：不送模型', () => {
    const analysis = analyzeRuleMatches(file('课件包.zip', 'archive'), '课件内容')
    assert.equal(analysis.classification.subdir, '课件')
    assert.equal(analysis.isAmbiguous, false)
  })

  it('RuleBasedAdapter 与规则分析共用同一套规则（结果一致）', () => {
    const target = file('作业一.docx')
    const analysis = analyzeRuleMatches(target, '')
    const adapter = new RuleBasedAdapter()
    assert.deepEqual(adapter.classify(target, ''), analysis.classification)
  })
})

describe('办公用途复合词', () => {
  const cases = [
    ['合同协议', '合同协议', '合同协议-展品布置.txt', '物品领用台账.md', '这是物品领用台账，合同协议编号仅供查找。'],
    ['票据报销', '票据', '票据报销-交通费用.md', '窗口值守排班.txt', '以下是窗口值守排班，票据报销窗口另有值班人员。'],
    ['技术文档', '技术文档', '技术文档-接口切换.txt', '馆藏交接清单.md', '这是馆藏交接清单，技术文档已另附。'],
    ['通知公告', '通知公告', '通知公告-借阅时间调整.md', '印刷费用明细.txt', '这是印刷费用明细，通知公告共印制三十份。'],
  ] as const

  for (const [keyword, subdir, title, otherTitle, otherSnippet] of cases) {
    it(`文件名含${keyword}时归入${subdir}`, () => {
      const result = analyzeRuleMatches(file(title))
      assert.deepEqual(result.matchedSubdirs, [subdir])
      assert.equal(result.classification.subdir, subdir)
      assert.equal(result.classification.confidenceTier, 'medium')
      assert.equal(result.isAmbiguous, false)
    })

    it(`正文仅提及${keyword}的其他材料仍需复核`, () => {
      const result = analyzeRuleMatches(file(otherTitle), otherSnippet)
      assert.notEqual(result.classification.subdir, subdir)
      assert.equal(result.isAmbiguous, true)
    })
  }
})

describe('文件名同义词组（FR-06）', () => {
  const groups = [
    ['课件', ['课件', '课程讲义', '授课讲义', '课程講義', '講義', '讲义', '授课材料', '教学材料']],
    ['会议纪要', ['会议纪要', '会议记录', '碰头记录', '讨论记录']],
    ['合同协议', ['采购合同', '租赁合同', '劳动合同', '合同协议', '合同', '协议', '合约']],
    ['票据', ['增值税发票', '电子发票', '报销凭证', '票据报销', '票据', '发票', '收据', '报销单']],
    ['作业', ['作业', '习题', '复习题', '练习题', '练习']],
  ] as const
  for (const [subdir, terms] of groups) {
    for (const term of terms) {
      it(`文件名包含「${term}」时以该词为中档依据归入「${subdir}」`, () => {
        const result = analyzeRuleMatches(file(`本周${term}-甲.pdf`))
        assert.equal(result.classification.subdir, subdir)
        assert.equal(result.classification.confidenceTier, 'medium')
        assert.deepEqual(result.classification.keywords, [term])
        assert.deepEqual(result.matchedKeywords, [term])
        assert.match(result.classification.reason, new RegExp(`文件名包含「${term}」`, 'u'))
        assert.equal(result.isAmbiguous, false)
      })
    }
  }

  it('课程和讲义之间有空格时记录实际命中的「讲义」', () => {
    const result = analyzeRuleMatches(file('课程 讲义.pdf'))
    assert.equal(result.classification.subdir, '课件')
    assert.equal(result.classification.confidenceTier, 'medium')
    assert.deepEqual(result.classification.keywords, ['讲义'])
    assert.equal(result.isAmbiguous, false)
  })

  it('同义词只在正文出现，即使附近还提到格式或其他同义词也需复核', () => {
    const result = analyzeRuleMatches(file('资料清单.txt'), '附上 PPT 讲义与授课材料。')
    assert.equal(result.classification.subdir, '未归类')
    assert.deepEqual(result.ambiguityReasons, ['weak-purpose'])
    assert.ok(result.matchedKeywords.includes('讲义'))
  })
})

describe('FR-06：跨场景用途白名单', () => {
  it('所有用途、别名、证据及固定大类一致，同义词不会派生平行目录', () => {
    const leaves = new Set<string>()
    for (const [topic, leaf, ...aliases] of PURPOSES) {
      assert.ok(!leaves.has(leaf) && leaf.length >= 2 && leaf.length <= 8, leaf)
      leaves.add(leaf)
      assert.ok(isConcreteTopic(topic))
      assert.equal(LEAF_TOPICS.get(leaf), topic)
      assert.ok(CLASSIFICATION_SUBDIRS.has(leaf))
      for (const term of [leaf, ...aliases]) {
        assert.equal(canonicalLeaf(term), leaf, term)
        assert.deepEqual([...titlePurposes(term).keys()], [leaf], term)
        assert.equal(analyzeRuleMatches(file(term + '.pdf')).classification.subdir, leaf, term)
        assert.ok(LEAF_EVIDENCE.get(leaf)?.includes(term))
      }
    }
    assert.ok(CLASSIFICATION_SUBDIRS.size <= 120)
  })

  it('区分完整词、交叠词及真正的用途冲突', () => {
    for (const [name, expected] of [
      ['本月报价单.xlsx', '报价单'], ['本周报销单.pdf', '票据'], ['周工作总结.docx', '工作成果'],
      ['新产品推广方案.pptx', '营销推广'], ['新产品推广文案.docx', '营销推广'],
      ['年度项目计划.pptx', '项目任务'], ['王明_ＣＶ.pdf', '求职材料'], ['My_Cover_Letter.pdf', '求职材料'],
      ['简历-个人简历.pdf', '求职材料'], ['opencv.pdf', '未归类'], ['报告.pdf', '未归类'],
      ['新建文档.pdf', '未归类'], ['周报名表.xlsx', '未归类'],
    ] as const) assert.equal(analyzeRuleMatches(file(name)).classification.subdir, expected, name)
    assert.deepEqual(correctModelTopic('求职_个人简历.pdf', '人事与求职'), { topic: '人事与求职', leaf: '求职材料' })
    assert.equal(analyzeRuleMatches(file('全家福.jpg', 'image')).classification.subdir, '家庭相册')
    const conflict = analyzeRuleMatches(file('个人简历与体检报告.pdf'))
    assert.equal(conflict.classification.confidenceTier, 'low')
    assert.equal(conflict.classification.subdir, '未归类')
    assert.ok(conflict.ambiguityReasons.includes('rule-conflict'))
  })

  it('九组旧名归入标准目录，同组混合名称不构成用途冲突或两条独立证据', () => {
    for (const [first, second, leaf] of [
      ['求职简历', '求职信', '求职材料'], ['招聘信息', '面试资料', '招聘面试'],
      ['入职材料', '离职材料', '入离职材料'], ['营销方案', '宣传文案', '营销推广'],
      ['招标文件', '投标文件', '招投标材料'], ['海报设计', '品牌设计', '视觉设计'],
      ['差旅行程', '旅行计划', '行程计划'], ['交通预订', '住宿预订', '出行预订'],
      ['开题报告', '研究计划', '科研准备'],
    ] as const) {
      assert.equal(canonicalLeaf(first), leaf)
      assert.equal(canonicalLeaf(second), leaf)
      assert.equal(CLASSIFICATION_SUBDIRS.has(first), false)
      assert.equal(CLASSIFICATION_SUBDIRS.has(second), false)
      const result = analyzeRuleMatches(file(first + '与' + second + '.docx'), first + '、' + second)
      assert.equal(result.classification.subdir, leaf)
      assert.equal(result.classification.confidenceTier, 'medium')
      assert.equal(result.isAmbiguous, false)
    }
  })
})

describe('FR-06：本地用途关键词与字段', () => {
  it('名称和正文都排除非教学作业，普通提交要求交给模型', () => {
    for (const term of ['施工作业', '高空作业', '有限空间作业']) {
      const result = analyzeRuleMatches(file(term + '安全须知.pdf'), term + '开始前必须检查设备。')
      assert.ok(!result.matchedSubdirs.includes('作业'))
      assert.equal(result.isAmbiguous, true)
    }
    assert.equal(uniqueBodyPurpose('报备要求：请于周三之前提交申请。'), undefined)
    assert.equal(uniqueBodyPurpose('课程要求：请于周三之前提交习题。'), '作业')
    assert.equal(uniqueBodyPurpose('附有资产负债表供查阅。'), undefined)
  })

  it('具体标题和不同组的正文线索可以独立确定用途', () => {
    for (const [name, body, leaf] of [
      ['部门周会纪要', '与会者：张三、李四。决议事项：下周开展评审。', '会议纪要'],
      ['高数期中试题', '多选题共五道，论述题共两道。', '考试资料'],
      ['采购订货单', '供货单位：华东商行，到货日期：2026-12-20。', '采购订单'],
      ['课程成绩登记表', '学号\t课程成绩\nS01\t91', '成绩单'],
    ] as const) {
      assert.equal(analyzeRuleMatches(file(name + '.pdf')).classification.subdir, leaf)
      assert.equal(uniqueBodyPurpose(body), leaf)
    }
    assert.equal(uniqueBodyPurpose('交付日期与到货日期以实际签收为准。'), undefined)
  })

  it('成绩栏目仅在填有有效分数时支持高档', () => {
    for (const score of ['', '101', '86']) {
      const result = assessBodyConfidence({ leaf: '成绩单', fileType: 'document', spreadsheet: true,
        titleMatch: { leaf: '成绩单', clue: '成绩登记表' }, snapshot: '学号\t综合成绩\nS01\t' + score })
      assert.equal(result.tier, score === '86' ? 'high' : 'medium')
    }
  })
})

it('D-01：每个白名单小类均可按文件名和关联正文独立核验，空栏不能升档', () => {
  assert.deepEqual(new Set(Object.keys(fields)), new Set(LEAF_TOPICS.keys()))
  for (const leaf of LEAF_TOPICS.keys()) {
    const named = analyzeRuleMatches(file(leaf + '.txt'))
    assert.equal(named.classification.subdir, leaf, leaf)
    assert.deepEqual(named.matchedSubdirs, [leaf])
    assert.equal(named.isAmbiguous, false, leaf)
    const clue = named.classification.keywords[0]!
    const term = fields[leaf]![0]![0]!
    const assess = (snapshot: string) => assessBodyConfidence({
      leaf, snapshot, fileType: 'document', titleMatch: { leaf, clue },
    })
    const filled = leaf === '成绩单' ? '学号\t期末成绩\nS02\t83' : leaf === '求职材料'
      ? '求职意向：应聘产品经理' : term + '：具体说明内容。'
    assert.equal(assess(filled).tier, 'high', leaf)
    assert.notEqual(assess(term + '：____').tier, 'high', leaf)
    assert.notEqual(assess(leaf).tier, 'high', leaf)
  }
})
