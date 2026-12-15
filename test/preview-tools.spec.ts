import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/renderer/preview-tools.js', import.meta.url), 'utf8')
const { searchTerms, matchFile, suggestedStem } = runInNewContext(
  source + '\n;({ searchTerms, matchFile, suggestedStem })',
)

const file = {
  fromPath: 'D:/甲/007.pdf', targetPath: 'D:/甲/文书/007.pdf', status: 'pending',
  keywords: ['预算', '培训', '未提供'], snippet: '学院会议纪要 预算用于培训',
}

test('FR-13/14：改名和移动后可按原名、新名、正文和多关键词检索', () => {
  const moved = { fromPath: file.fromPath, toPath: 'D:/乙/工作/新名称.pdf' }
  for (const query of ['００７', '新名称', '工作', '学院', '培训，预算', '会议 预算']) {
    assert.equal(matchFile(searchTerms(query), file, moved), true)
  }
  assert.equal(matchFile(searchTerms('预算 科研'), file, moved), false)
  assert.equal(matchFile(searchTerms('新名称'), undefined, moved), true)
})

test('FR-07：通用名优先取正文标题，关键词必须能在原文核对', () => {
  assert.equal(suggestedStem(file), '学院会议纪要')
  assert.equal(suggestedStem({ ...file, snippet: '培训相关的预算安排' }), '预算-培训')
  assert.equal(suggestedStem({ ...file, snippet: '其他文字' }), '')
  assert.equal(suggestedStem({ ...file, snippet: '外部/路径', keywords: ['外部/路径'] }), '')
})

test('BR-01/02：已有明确名称、已避让重名或已确认时不生成候选', () => {
  for (const part of [
    { status: 'confirmed' }, { attempted: true }, { snippet: '' },
    { targetPath: 'D:/甲/文书/007 (1).pdf' },
    { fromPath: 'D:/甲/学院工作通知.pdf', targetPath: 'D:/乙/学院工作通知.pdf' },
  ]) assert.equal(suggestedStem({ ...file, ...part }), '')
})
