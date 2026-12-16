import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/renderer/preview-tools.js', import.meta.url), 'utf8')
const { searchTerms, matchFile, suggestedStem, rankedFiles } = runInNewContext(
  source + '\n;({ searchTerms, matchFile, suggestedStem, rankedFiles })',
)

test('FR-07：随机字母名从正文提取标题，明确英文名和已手改名称不动', () => {
  const path = 'D:/样本/asdhakdgwk.pdf'
  const item = { fromPath:path, targetPath:path, status:'pending', snippet:'共享工作室使用申请 记录人员培训与活动计划。' }
  assert.equal(suggestedStem(item), '共享工作室使用申请')
  assert.equal(suggestedStem({ ...item, status:'conflict' }), '共享工作室使用申请')
  const numbered = { ...item, targetPath:'D:/目标/asdhakdgwk (1).pdf' }
  assert.equal(suggestedStem(numbered), '')
  assert.equal(suggestedStem(numbered, numbered.targetPath), '共享工作室使用申请')
  assert.equal(suggestedStem({ ...item, fromPath:'SummaryReport.pdf', targetPath:'SummaryReport.pdf' }), '')
})

test('FR-08：原名和建议名相同的文件跨目录可核对，已排除或已执行的文件不参与', () => {
  const relatedNames = runInNewContext(source + '\nrelatedNames')
  const rows = ['甲','乙','丙','丁'].map((dir, id) => ({
    id, fromPath:dir + '/第六批资料.docx', targetPath:dir + '/合同/第六批资料.docx',
    status:id === 2 ? 'excluded' : 'pending', attempted:id === 3,
  }))
  const drafts = rows.map(item => ({ item, stem:'设备巡检服务协议' }))
  const groups = relatedNames(rows, drafts)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].members.length, 2)
  assert.equal(groups[0].labels.join(','), '第六批资料.docx,设备巡检服务协议.docx')
  rows[1]!.fromPath = rows[1]!.targetPath = '乙/另一份.docx'
  assert.equal(relatedNames(rows, drafts).length, 1)
  assert.equal(relatedNames(rows, []).length, 0)
})

test('工作记录按文件名、关键词、正文、分散命中排序，结果页也识别新名', () => {
  const terms = searchTerms('工作记录')
  const rows = [{snippet:'工作情况和检查记录'}, {snippet:'工作记录'}, {keywords:['工作记录']}, {fileName:'工作记录.docx'}]
  assert.deepEqual(Array.from(rankedFiles(rows,terms)), [...rows].reverse())
  const moved = [{ evidence: rows[1] }, { toPath:'D:/工作记录.pdf' }]
  assert.deepEqual(Array.from(rankedFiles(moved,terms,true)), [...moved].reverse())
})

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
