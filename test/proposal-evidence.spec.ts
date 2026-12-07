import assert from 'node:assert/strict'
import { test } from 'node:test'
import { composeEvidence, type EvidenceInput } from '../src/domain/proposal-evidence.ts'

const facts = { matchedKeywords: [], snippet: '', leaf: '采购合同', topic: '文书档案' } satisfies Omit<EvidenceInput, 'source'>

test('规则依据列出两项已命中的词与用途小类', () => {
  const evidence = composeEvidence({ ...facts, source: 'rule', matchedKeywords: ['采购', '付款期限'] })
  assert.deepEqual(evidence, {
    text: '文件名或正文命中「采购、付款期限」，按用途归入「采购合同」',
    parts: ['文件名或正文命中「采购、付款期限」', '按用途归入「采购合同」'],
  })
})

test('模型依据展示片段的前 60 字', () => {
  const snippet = `${'文'.repeat(59)}𠮷剩余文本`
  assert.deepEqual(composeEvidence({ ...facts, source: 'model', snippet }).parts, [
    '模型建议：采购合同', `依据片段「${'文'.repeat(59)}𠮷」`,
  ])
})

test('模型缺少正文时使用明确的无正文文案', () => {
  const { text } = composeEvidence({ ...facts, source: 'model', snippet: '\n\t ' })
  assert.equal(text, '模型建议：采购合同；依据片段「无正文」')
})

test('映射、历史和本批复用分别说明大类依据', () => {
  assert.equal(composeEvidence({ ...facts, source: 'mapped' }).text, '用途「采购合同」按固定映射归入「文书档案」')
  assert.equal(composeEvidence({ ...facts, source: 'history' }).text, '沿用本目录历史大类「文书档案」')
  assert.equal(composeEvidence({ ...facts, source: 'batch' }).text, '沿用本批次同用途的大类「文书档案」')
  assert.equal(composeEvidence({ ...facts, source: 'mapped', topic: null }).text, '未能确定可用大类，暂放兜底目录')
})

test('兜底、泛词和路径校验失败分别给出对应文案', () => {
  assert.equal(composeEvidence({ ...facts, source: 'fallback' }).text, '未能确定可用大类，暂放兜底目录')
  assert.equal(composeEvidence({ ...facts, source: 'broad', leaf: '材料' }).text, '用途名「材料」过于宽泛，需复核')
  assert.equal(composeEvidence({ ...facts, source: 'unplaced' }).text, '两级目录未通过路径校验，待用户指定目标')
})

test('换行片段清洗为单行并截断超长内容', () => {
  const { text } = composeEvidence({ ...facts, source: 'model', snippet: `甲\r\n\t${'乙'.repeat(300)}\u2028丙` })
  assert.equal(text, `模型建议：采购合同；依据片段「甲 ${'乙'.repeat(58)}」`)
})
