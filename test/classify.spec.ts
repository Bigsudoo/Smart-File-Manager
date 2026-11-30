/**
 * 规则匹配分析与歧义闸门（零 IO、纯函数）。
 *
 * 依据：D-01 置信档、BR-24 默认勾选、ADR-005 模型只做语义。
 * 口径：未命中必送模型；规则冲突必送；置信不足且无正文证据时才送。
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
  it('唯一命中且置信 high：不歧义（不送模型）', () => {
    const analysis = analyzeRuleMatches(file('实验记录.docx'), '本次实验完成度较高')
    assert.equal(analysis.classification.subdir, '实验报告')
    assert.equal(analysis.classification.confidenceTier, 'high')
    assert.equal(analysis.isAmbiguous, false)
    assert.deepEqual(analysis.ambiguityReasons, [])
  })

  it('未命中任何规则：标记 unmatched', () => {
    const analysis = analyzeRuleMatches(file('苹果.txt'), '水果 营养')
    assert.equal(analysis.classification.subdir, '未归类')
    assert.equal(analysis.classification.confidenceTier, 'low')
    assert.equal(analysis.isAmbiguous, true)
    assert.deepEqual(analysis.ambiguityReasons, ['unmatched'])
  })

  it('正文提及特定用途时不套用文件名规则，文件名有多个用途时仍送复核', () => {
    assert.equal(analyzeRuleMatches(file('附件.txt'), '见会议纪要').isAmbiguous, true)
    const conflict = analyzeRuleMatches(file('会议纪要及电子发票.docx'))
    assert.deepEqual(conflict.matchedSubdirs, ['会议纪要', '票据'])
    assert.ok(conflict.ambiguityReasons.includes('rule-conflict'))
  })

  it('命中多条规则且目录不同：标记 rule-conflict，建议保留首个命中', () => {
    const analysis = analyzeRuleMatches(file('实验报告.docx'), '')
    assert.deepEqual(analysis.matchedSubdirs, ['实验报告', '报告'])
    assert.equal(analysis.classification.subdir, '实验报告', '保持规则表顺序的优先级')
    assert.equal(analysis.isAmbiguous, true)
    assert.ok(analysis.ambiguityReasons.includes('rule-conflict'))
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
