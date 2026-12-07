/**
 * 规则匹配分析与歧义闸门（零 IO、纯函数）。
 *
 * 依据：D-01 置信档、BR-24 默认勾选、ADR-005 模型只做语义。
 * 口径：单一正文关键词、未命中和规则冲突都进入模型复核。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { RuleBasedAdapter, analyzeRuleMatches } from '../src/domain/classify.ts'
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

  it('唯一命中且置信 high：不歧义（不送模型）', () => {
    const analysis = analyzeRuleMatches(file('实验报告.docx'), '本次实验完成度较高')
    assert.equal(analysis.classification.subdir, '实验报告')
    assert.equal(analysis.classification.confidenceTier, 'high')
    assert.equal(analysis.isAmbiguous, false)
    assert.deepEqual(analysis.ambiguityReasons, [])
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

  it('用 ISBN 和出版信息识别书籍，章节标题单独出现仍不足以分类', () => {
    const chapter = file('第五节 近代转型.pdf')
    assert.equal(analyzeRuleMatches(chapter, '第五节 近代转型').isAmbiguous, true)
    const book = analyzeRuleMatches(chapter, '作者 王明　历史出版社　ISBN 9781234567890')
    assert.equal(book.classification.subdir, '书籍')
    assert.equal(book.isAmbiguous, false)
  })

  it('正文提及特定用途时不套用文件名规则，文件名有多个用途时仍送复核', () => {
    assert.equal(analyzeRuleMatches(file('附件.txt'), '见会议纪要').isAmbiguous, true)
    const conflict = analyzeRuleMatches(file('会议纪要及电子发票.docx'))
    assert.deepEqual(conflict.matchedSubdirs, ['会议纪要', '票据'])
    assert.ok(conflict.ambiguityReasons.includes('rule-conflict'))
  })

  it('实验报告的通用后缀不导致歧义，独立的报告命中仍保留', () => {
    const analysis = analyzeRuleMatches(file('实验报告.docx'), '')
    assert.deepEqual(analysis.matchedSubdirs, ['实验报告'])
    assert.equal(analysis.isAmbiguous, false)
    const conflict = analyzeRuleMatches(file('实验报告与项目报告.docx'))
    assert.deepEqual(conflict.matchedSubdirs, ['实验报告', '报告'])
    assert.ok(conflict.ambiguityReasons.includes('rule-conflict'))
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
