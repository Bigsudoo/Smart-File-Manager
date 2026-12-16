/**
 * 规则匹配分析与歧义闸门（零 IO、纯函数）。
 *
 * 依据：D-01 置信档、BR-24 默认勾选、ADR-005 模型只做语义。
 * 口径：单一正文关键词、未命中和规则冲突都进入模型复核。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PURPOSES, titlePurposes } from '../src/domain/category-catalog.ts'
import { correctModelTopic, modelCategoryEvidenceText, reviewModelLeaf } from '../src/domain/category-confidence.ts'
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
    assert.equal(reviewModelLeaf('文档.txt', '技术文档', '整理文档')?.confidenceTier, 'low')
    assert.equal(reviewModelLeaf('资料.txt', '考试资料', '整理资料')?.confidenceTier, 'low')
  })

  it('A：大类误填走大类修正，有唯一标题用途时补全小类', () => {
    assert.deepEqual(correctModelTopic('申请材料-共享工作室使用申请.docx', '申请与证明'), {
      topic: '申请与证明', leaf: '申请材料',
    })
    assert.deepEqual(correctModelTopic('交接.txt', '文书档案'), { topic: '文书档案', leaf: null })
    assert.equal(correctModelTopic('一层大厅周五起.md', '通知公告'), undefined)
    assert.equal(reviewModelLeaf('交接.txt', '文书档案', '整理交接内容'), undefined)
    assert.equal(reviewModelLeaf('交接.txt', '未归类', '用途不明'), undefined)
  })

  it('B：证据文本去掉扩展名和包装前缀，保留文件名与理由之间的换行', () => {
    assert.equal(modelCategoryEvidenceText('场馆往返.TXT', '模型建议：交通费用记录'), '场馆往返\n交通费用记录')
    assert.equal(modelCategoryEvidenceText('一层大厅周五起.md', '模型建议（仅依据文件名和相对路径）：暂停窗口办理通知'),
      '一层大厅周五起\n暂停窗口办理通知')
    assert.equal(modelCategoryEvidenceText('介绍.TXT', '模型建议（仅依据文件名和相对路径）'), '介绍\n')
  })

  for (const [name, reason] of [
    ['一层大厅周五起.md', '暂停窗口办理通知'], ['冬令时段更新.md', '调整开放时段通知'],
    ['北区门口12月起.txt', '增设访客核验台通知'], ['南广场11月18日.txt', '地面清洗通知'],
  ] as const) {
    it(`B：保留「${name}」对应的通知公告并记录「通知」`, () => {
      assert.deepEqual(reviewModelLeaf(name, '通知公告', reason), {
        reasonSuffix: '（依据：通知）',
      })
    })
  }

  it('B：理由能支持物品管理，英文和数字只接受整词命中', () => {
    assert.deepEqual(reviewModelLeaf('三楼靠窗小室.md', '物品管理', '物品管理与交接'), {
      reasonSuffix: '（依据：物品）',
    })
    assert.equal(reviewModelLeaf('API部署.txt', 'API手册', '接口说明')?.reasonSuffix, '（依据：api）')
    assert.equal(reviewModelLeaf('CAPITAL.txt', 'API手册', '接口说明')?.confidenceTier, 'low')
    assert.equal(reviewModelLeaf('ISO-9001.txt', 'ISO 9001', '标准参考')?.reasonSuffix, '（依据：iso）')
    assert.equal(reviewModelLeaf('190010.txt', '9001', '标准参考')?.confidenceTier, 'low')
  })

  it('B：专项汇总和容器启动顺序用类目词表确认小类', () => {
    assert.deepEqual(reviewModelLeaf('专项汇总.pdf', '实验报告', '模型建议：恒温箱重复性'), {
      reasonSuffix: '（依据：重复性）',
    })
    assert.deepEqual(reviewModelLeaf('容器启动顺序.md', '技术文档', '模型建议：容器启动顺序'), {
      reasonSuffix: '（依据：容器启动）',
    })
  })

  it('小类证据不足只降档，有证据保留原档，两者都保持原落位', () => {
    const input = {
      subdir: '考试资料', topic: '教学相关', targetPath: 'D:\\课程资料\\教学相关\\考试资料\\场馆往返.txt',
      confidenceTier: 'medium',
    }
    assert.deepEqual({ ...input, ...reviewModelLeaf('场馆往返.txt', input.subdir, '交通费用记录') }, {
      ...input, confidenceTier: 'low', reasonSuffix: '；小类名缺少可核验证据，建议复核（不影响落位）',
    })
    assert.deepEqual({ ...input, ...reviewModelLeaf('考试须知.txt', input.subdir, '相关事项') }, {
      ...input, reasonSuffix: '（依据：考试）',
    })
    assert.equal(reviewModelLeaf('周四行程.txt', '站点规划', '往返交通')?.confidenceTier, 'low')
  })

  it('E：申请先归一为申请材料并核验理由，其他两字泛词仍受原判定', () => {
    assert.equal(canonicalLeaf('申请'), '申请材料')
    assert.equal(isBroadCategoryLeaf(canonicalLeaf('申请')), false)
    assert.equal(isBroadCategoryLeaf(canonicalLeaf('记录')), true)
    assert.deepEqual(reviewModelLeaf('申请材料-共享工作室使用申请.xlsx', '申请', '记录工作室使用申请'), {
      reasonSuffix: '（依据：申请）',
    })
    assert.equal(reviewModelLeaf('周四行程.txt', '申请', '往返交通')?.confidenceTier, 'low')
  })
})

describe('歧义判定：analyzeRuleMatches', () => {
  it('仅正文一项关键词不得定类，重复出现仍按一次命中处理', () => {
    const notice = file('内部通道封闭.md')
    for (const snippet of ['此处因吊装作业封闭。', '吊装作业结束后撤除作业围挡。']) {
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
    const filenameOnly = analyzeRuleMatches(file('采购订单.xlsx'), '一只小鸟落在窗台上').classification
    assert.equal(filenameOnly.subdir, '采购订单')
    assert.equal(filenameOnly.confidenceTier, 'low')
    assert.match(filenameOnly.reason, /正文缺少支持/)
    const construction = analyzeRuleMatches(file('课程作业.txt'), '西侧通道因吊装作业临时封闭，请绕行。')
    assert.equal(construction.classification.confidenceTier, 'low')
    assert.equal(construction.isAmbiguous, true)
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
    ['合同协议', '合同', '合同协议-展品布置.txt', '物品领用台账.md', '这是物品领用台账，合同协议编号仅供查找。'],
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
    ['合同', ['采购合同', '租赁合同', '劳动合同', '合同协议', '合同', '协议', '合约']],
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
