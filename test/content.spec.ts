/**
 * 正文抽取与"正文参与分类"（FR-04/06）。
 * - 文本、Office 和可用的 PDF 文字层抽取；无内容时可解释；
 * - 扫描时正文关键词会参与分类，并写进建议片段（预览与发送预览可核对）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { PURPOSES } from '../src/domain/category-catalog.ts'
import { extractSnippet, readPreview } from '../src/domain/content.ts'
import { assessPdfText, extractText } from '../src/shared/text-extract.mjs'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

function makeTextPdf(text: string): string {
  const stream = `BT /F1 12 Tf 36 720 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = []
  for (const [index, object] of objects.entries()) {
    offsets.push(String(pdf.length).padStart(10, '0'))
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = pdf.length
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map((offset) => `${offset} 00000 n \n`).join('')
  return pdf + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}

/** 构造最小 ZIP，用于 Office 部件解析测试。 */
function makeZip(entries: Record<string, string | Buffer>, deflated: readonly string[] = []): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name)
    const original = typeof content === 'string' ? Buffer.from(content) : content
    const method = deflated.includes(name) ? 8 : 0
    const data = method === 8 ? deflateRawSync(original) : original
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(original.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(original.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

let dir = ''
let db: Database
let service: TaskService
const xlsParserPath = 'D:/tools/folio-legacy-sheet/node_modules/@e965/xlsx'

beforeEach(async () => {
  dir = await makeTempDir('folio-content-')
  db = openDatabase(join(dir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(dir)
})

describe('extractText', () => {
  it('并排预览读取文档段落、表格列、幻灯片和 PDF 原页数据', async () => {
    const doc = join(dir, '预览.docx')
    await writeFile(doc, makeZip({'word/document.xml':'<w:p><w:t>标题</w:t></w:p><w:p><w:t>下一段</w:t></w:p>'}))
    assert.equal((await readPreview(doc)).content, '标题\n下一段')
    const sheet = join(dir, '预览.xlsx')
    await writeFile(sheet, makeZip({
      'xl/sharedStrings.xml':'<si><t>预算</t></si>',
      'xl/worksheets/sheet1.xml':'<row><c r="A1" t="s"><v>0</v></c><c r="C1"><v>300</v></c></row>',
    }))
    assert.match((await readPreview(sheet)).content, /预算\t\t300/)
    const slides = join(dir, '预览.pptx')
    await writeFile(slides, makeZip({'ppt/slides/slide1.xml':'<a:p><a:t>第一页</a:t></a:p>'}))
    assert.match((await readPreview(slides)).content, /第一页/)
    const pdf = makeTextPdf('preview')
    const path = await touch(dir, '原页.pdf', pdf)
    assert.equal(Buffer.from((await readPreview(path)).content, 'base64').toString(), pdf)
  })

  it('文本文件抽取正文片段', async () => {
    const file = join(dir, 'a.txt')
    await writeFile(file, '第一行\n第二行 路由配置', 'utf8')
    const result = await extractText(file)
    assert.equal(result.note, null)
    assert.match(result.text, /路由配置/)
  })

  it('docx 解析 word/document.xml', async () => {
    const file = join(dir, 'a.docx')
    await writeFile(
      file,
      makeZip({
        'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>本实验报告的内容</w:t></w:r></w:p></w:body></w:document>',
      }),
    )
    const result = await extractText(file)
    assert.equal(result.note, null)
    assert.match(result.text, /本实验报告的内容/)
  })

  it('大 DOCX 优先读取继承的大纲标题并略过包内图片', async () => {
    const file = join(dir, '1.docx')
    const entries = {
      'word/styles.xml': '<w:styles><w:style w:type="paragraph" w:styleId="OutlineBase"><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
        '<w:style w:type="paragraph" w:styleId="Custom"><w:basedOn w:val="OutlineBase"/></w:style></w:styles>',
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>' + '重复模板文字'.repeat(100) +
        '</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Custom"/></w:pPr><w:r><w:t>作业要求：配置 VLAN</w:t></w:r></w:p></w:body></w:document>',
      'word/media/fixture.png': Buffer.alloc(3 * 1024 * 1024),
    }
    await writeFile(file, makeZip(entries, ['word/document.xml', 'word/styles.xml']))
    const extracted = await extractSnippet(file)
    assert.ok(extracted.snippet.startsWith('作业要求：配置 VLAN'))
    assert.ok(extracted.snippet.length <= 400)
    assert.match(extracted.note ?? '', /标题导航或目录/)
  })

  it('无导航的巨大压缩正文能抽取未闭合长段落中的开头文字', async () => {
    const file = join(dir, '2.docx')
    const xml = '<w:document><w:body><w:p><w:r><w:t>课件内容：路由配置。' +
      '这一段没有标题导航。'.repeat(100_000) + '</w:t></w:r></w:p></w:body></w:document>'
    await writeFile(file, makeZip({
      'word/document.xml': xml,
      'word/media/fixture.bin': Buffer.alloc(3 * 1024 * 1024),
    }, ['word/document.xml']))
    const extracted = await extractSnippet(file)
    assert.ok(extracted.snippet.startsWith('课件内容：路由配置'))
    assert.equal(extracted.snippet.length, 400)
    assert.match(extracted.note ?? '', /正文抽样/)
  })

  it('DOCX 重读可以复用片段，改写同名文件后读取新正文', async () => {
    const file = join(dir, '3.docx')
    const makeDocument = (text: string) => makeZip({
      'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>',
    })
    await writeFile(file, makeDocument('本次作业需要配置交换机'))
    const first = await extractSnippet(file)
    assert.deepEqual(await extractSnippet(file), first)
    await writeFile(file, makeDocument('本份课件介绍三层交换机与 VLAN 之间的关系'))
    const second = await extractSnippet(file)
    assert.match(second.snippet, /本份课件/)
    assert.notEqual(second.snippet, first.snippet)
  })

  it('pptx 解析幻灯片文本', async () => {
    const file = join(dir, 'a.pptx')
    await writeFile(
      file,
      makeZip({
        'ppt/slides/slide1.xml': '<p:sld><a:t>课件第三章</a:t></p:sld>',
      }),
    )
    const result = await extractText(file)
    assert.match(result.text, /课件第三章/)
  })

  it('xlsx 读取工作表名、共享字符串及内联表头', async () => {
    const file = join(dir, 'a.xlsx')
    await writeFile(file, makeZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="考核"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>评价标准</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><c t="s"><v>0</v></c><c t="inlineStr"><is><t>评分细则</t></is></c></worksheet>',
    }))
    assert.deepEqual(await extractText(file), { text: '考核 评价标准 评分细则', note: null })
  })

  it('旧版 xls 的表头正文可供本地规则分类', {
    skip: !existsSync(join(xlsParserPath, 'package.json')),
  }, async () => {
    const xls = createRequire(import.meta.url)(xlsParserPath)
    const book = xls.utils.book_new()
    xls.utils.book_append_sheet(book, xls.utils.aoa_to_sheet([['实验报告', '路由配置']]), '登记表')
    const file = join(dir, '附件.xls')
    await writeFile(file, xls.write(book, { bookType: 'biff8', type: 'buffer' }))
    assert.deepEqual(await extractSnippet(file), { snippet: '登记表 实验报告 路由配置', note: null })
  })

  it('损坏的旧版 Office 文件返回原因并保留分类流程', async () => {
    const root = join(dir, 'root')
    await touch(root, '附件.doc', '不是有效的 Word 文件')
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal!.snippet, '')
    assert.match(proposal!.reason, /旧版 Office 正文未解析/)
    assert.match(proposal!.targetPath, /未归类/)
  })

  it('PDF 不伪造正文，返回明确 note', async () => {
    const file = join(dir, 'a.pdf')
    await writeFile(file, 'not really pdf', 'utf8')
    const result = await extractText(file)
    assert.equal(result.text, '')
    assert.match(result.note ?? '', /PDF 正文未解析/)
  })
})

describe('正文参与分类', () => {
  it('FR-06：文档清单与索引的条目不参与规则定档或模型候选', async () => {
    const root = join(dir, 'root')
    const headers = ['文件名', '分类', '说明']
    const row = ['会议纪要.docx', '会议纪要', '参会人员、会议决议']
    const source = row[0]!
    const names = ['资料台账.csv', '文件索引.tsv', '附件清单.md', '文件一览.json', '档案台账.xlsx', '资料索引.docx']
    await touch(root, names[0]!, '\uFEFFrelative_path,expected_category,filing_type,notes\n"会议纪要.docx",会议纪要,明确,"参会人员,会议决议\n活动通知"\n票据报销.txt,票据')
    await touch(root, names[1]!, headers.join('\t') + '\n' + row.join('\t'))
    await touch(root, names[2]!, '# 文件清单\n\n| 文件名 | 类别 | 说明 |\n| --- | --- | --- |\n| ' + row.join(' | ') + ' |')
    await touch(root, names[3]!, JSON.stringify([{ fileName: source, category: row[1], notes: row[2] }]))
    await writeFile(join(root, names[4]!), makeZip({
      'xl/worksheets/sheet1.xml': '<worksheet>' + [headers, row].map(cells => '<row>' + cells.map(value =>
        `<c t="inlineStr"><is><t>${value}</t></is></c>`).join('') + '</row>').join('') + '</worksheet>',
    }))
    await writeFile(join(root, names[5]!), makeZip({
      'word/document.xml': '<w:document><w:body><w:tbl>' + [headers, row].map(cells => '<w:tr>' +
        cells.map(value => `<w:tc><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:tc>`).join('') +
        '</w:tr>').join('') + '</w:tbl></w:body></w:document>',
    }))
    const mixed = '一页摘要.md'
    await touch(root, mixed, '会议讨论了场地租用，现场决定周一交接。\n\n## 附件\n\n- 附件：外部通知.docx，正文称开放时段调整为中午。\n')
    const seen: Array<{ fileName: string; snippet: string }> = []
    service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, () => ({
      async test() { return { ok: true, latencyMs: 1, error: null } },
      async listModels() { return ['fake-model'] },
      async classify(files) {
        seen.push(...files)
        return files.map(({ fileName }) => ({ fileName, subdir: '会议纪要', topic: '会议纪要',
          keywords: ['会议讨论'], confidenceTier: 'high', reason: '会议讨论' }))
      },
    }))
    for (const mode of ['rules', 'local'] as const) {
      service.patchModelConfig(mode === 'rules' ? { mode } : { mode, baseUrl: 'http://127.0.0.1:11434/v1', model: 'fake-model' })
      const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document', 'other'] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const byName = new Map(service.listProposals(task.id).items.map(item => [item.fileName, item]))
      for (const name of names) {
        const item = byName.get(name)
        assert.ok(item, name)
        assert.equal(item.confidenceTier, 'low', name)
        assert.equal(item.targetPath, join(root, '未归类', name))
        assert.equal(item.confidenceEvidence?.code, 'referenceOnly', `${name}: ${item.confidenceEvidence?.snapshot}`)
        assert.deepEqual(item.confidenceEvidence?.excerpts, [])
        assert.match(item.confidenceEvidence?.snapshot ?? '', /会议纪要\.docx/)
      }
      if (mode === 'local') assert.ok(byName.get(mixed)?.confidenceEvidence?.excerpts.some(quote => quote.text === '会议讨论'))
    }
    assert.deepEqual(seen.map(file => file.fileName), [mixed])
    assert.doesNotMatch(seen[0]!.snippet, /外部通知|开放时段/)
  })

  it('D-01：保存越过预览截断点的实填结果，模板和报告用同一套正文定档', async () => {
    const root = join(dir, 'root')
    const notice = '冬季开放时段调整为上午九点至下午六点。已预约的参观团体请重新确认抵达时间。下午五点四十停止接待新访客。'
    await touch(root, '冬令时段更新.md', notice)
    await touch(root, '项目计划.md', '天刚亮，溪水从山坡流过。')
    await touch(root, '采购订单.txt', '供应商：华南公司 交货日期：12月1日')
    await touch(root, '采购订单-单组.txt', '供应商：华南公司 供货商：华南公司')
    await touch(root, '无法读取.pdf', 'invalid PDF')
    await touch(root, '普通图片.jpg', 'sample')
    await touch(root, '课件.zip', 'sample')
    const document = (result: string) => makeZip({
      'word/document.xml': '<w:document><w:body>' + [
        '实验步骤：使用量具记录四组读数。',
        '背景描述。'.repeat(100),
        result,
      ].map(paragraph => '<w:p><w:r><w:t>' + paragraph + '</w:t></w:r></w:p>').join('') + '</w:body></w:document>',
    })
    await writeFile(join(root, '三线摆法-实验报告模板.docx'), document('实验结果：____'))
    await writeFile(join(root, '三线摆法-实验报告.docx'), document('实验结果：测得 3.2 kg·m²'))
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const byName = new Map(service.listProposals(task.id).items.map(item => [item.fileName, item]))
    for (const [name, tier, code] of [
      ['冬令时段更新.md', 'high', 'nameAndBody'], ['项目计划.md', 'medium', 'limitedBody'],
      ['采购订单.txt', 'high', 'nameAndBody'], ['采购订单-单组.txt', 'high', 'nameAndBody'],
      ['无法读取.pdf', 'low', 'unreadable'], ['普通图片.jpg', 'medium', 'typeFallback'],
      ['课件.zip', 'low', 'unsupported'], ['三线摆法-实验报告模板.docx', 'low', 'template'],
      ['三线摆法-实验报告.docx', 'high', 'nameAndBody'],
    ] as const) {
      const proposal = byName.get(name)!
      assert.equal(proposal.confidenceTier, tier, name)
      const evidence = proposal.confidenceEvidence!
      assert.equal(evidence.code, code, name)
      if (tier === 'high') assert.ok(evidence.fileNameClue && name.includes(evidence.fileNameClue))
      for (const quote of evidence.excerpts) {
        assert.equal(evidence.source, 'body')
        assert.equal(evidence.snapshot.slice(quote.start, quote.end), quote.text, name)
      }
    }
    const reportedResult = byName.get('三线摆法-实验报告.docx')!.confidenceEvidence!.excerpts.find(item => item.kindEvidence)!
    assert.ok(reportedResult.start > 400)
    assert.equal(byName.get('课件.zip')?.confidenceEvidence?.source, 'fileName')
    assert.equal(byName.get('普通图片.jpg')?.confidenceEvidence?.source, 'fileType')
    db.prepare('UPDATE proposals SET confidence_evidence = NULL WHERE id = ?').run(byName.get('冬令时段更新.md')!.id)
    const legacy = service.listProposals(task.id).items.find(item => item.fileName === '冬令时段更新.md')!
    assert.equal(legacy.confidenceEvidence?.code, 'legacy')
    assert.deepEqual(legacy.confidenceEvidence?.excerpts, [])
  })

  it('FR-06：正文缺少本类别线索时保留文件名结论，出现其他类别证据时按冲突复核', async () => {
    const root = join(dir, 'root')
    const names = [...new Set([...PURPOSES.map(([, leaf]) => leaf), '实验报告', '技术文档', '课件', '作业', '笔记', '会议纪要'])]
    const text = '天刚亮，溪水从山坡流过，白鹭在浅滩上寻找食物。'
    for (const name of names) await touch(root, name + '.md', text)
    const headers = ['学号', '姓名', '行政班', '总评成绩', '成绩状态', 'S015', '计科2411', '78.00', '合格']
    await writeFile(join(root, '灯泡采购订单.xlsx'), makeZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="成绩单"/></sheets></workbook>',
      'xl/worksheets/sheet1.xml': '<worksheet>' + headers.map(value =>
        `<c t="inlineStr"><is><t>${value}</t></is></c>`).join('') + '</worksheet>',
    }))
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const { items } = service.listProposals(task.id, { limit: 1000 })
    assert.equal(items.length, names.length + 1)
    for (const item of items) {
      if (item.fileName.endsWith('.xlsx')) {
        assert.equal(item.confidenceTier, 'low', item.fileName)
        assert.match(item.targetPath, /未归类/, item.fileName)
        assert.match(item.reason, /采购订单.*成绩单.*冲突/)
        assert.match(item.snippet, /学号.*总评成绩/)
      } else {
        const expected = item.fileName.replace(/\.md$/, '')
        assert.equal(item.confidenceTier, 'medium', item.fileName)
        assert.equal(basename(dirname(item.targetPath)), expected, item.fileName)
        assert.equal(item.snippet, text)
      }
    }
  })

  it('大 DOCX 先用本机取样分类，无内容的编号 Office 项跳过模型（FR-06）', async () => {
    const root = await makeTempDir('folio-docx-scan-')
    const namedCalls: string[] = []
    try {
      service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, () => ({
        async test() { return { ok: true, latencyMs: 0, error: null } },
        async listModels() { return ['fixture-model'] },
        async classify(files) {
          namedCalls.push(...files.map(({ fileName }) => fileName))
          return files.map((_, index) => ({
            fileIndex: index + 1, subdir: '园区通知', topic: null, keywords: [], confidenceTier: 'medium', reason: '测试通知',
          }))
        },
      }))
      service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model' })
      const makeDocument = (body: string) => makeZip({
        'word/document.xml': '<w:document><w:body>' + body + '</w:body></w:document>',
        'word/media/fixture.png': Buffer.alloc(3 * 1024 * 1024),
      })
      await writeFile(join(root, '1.docx'), makeDocument('<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>论文与参考文献</w:t></w:r></w:p>'))
      await writeFile(join(root, '2.docx'), makeDocument('<w:p><w:r><w:drawing/></w:r></w:p>'))
      await touch(root, '附件/3.docx', '不是有效的 DOCX')
      await writeFile(join(root, '4.doc'), Buffer.alloc(2_000_001))
      await writeFile(join(root, '5.docx'), makeDocument('<w:p><w:r><w:t>园区周末将暂停供水，请提前通知住户，恢复时间由值班室公布。</w:t></w:r></w:p>'))

      const task = await service.createTask({ rangeRoots: [root] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const results = new Map(service.listProposals(task.id).items.map((item) => [basename(item.fileName), item]))
      assert.equal(results.size, 5)
      assert.deepEqual(namedCalls, ['5.docx'])
      assert.equal(results.get('1.docx')?.topic, '学术科研')
      assert.equal(results.get('1.docx')?.targetPath, join(root, '学术科研', '文献', '1.docx'))
      assert.match(results.get('1.docx')?.reason ?? '', /Word 标题/)
      for (const name of ['2.docx', '3.docx', '4.doc']) {
        assert.equal(results.get(name)?.confidenceTier, 'low')
        assert.match(results.get(name)?.targetPath ?? '', /未归类/)
        assert.match(results.get(name)?.reason ?? '', /缺少分类证据/)
      }
      assert.match(results.get('4.doc')?.reason ?? '', /超过 2 MB/)
      assert.match(results.get('5.docx')?.reason ?? '', /模型建议/)
    } finally {
      await cleanup(root)
    }
  })

  it('疑似乱码的 PDF 文字层进入 OCR 且不给分类提供乱码', () => {
    assert.deepEqual(assessPdfText('ㅢж㢸 \u0003 ᮽ᱄ഴᲥ \u0003 ⭞㘹ਚᆜ'), {
      snippet: '', note: 'PDF 文字层疑似乱码', needsOcr: true,
    })
    assert.deepEqual(assessPdfText('한국어与中文 English \r\n 可读正文'), {
      snippet: '한국어与中文 English 可读正文', note: null,
    })
  })

  it('超过原先 500 份额度后仍逐份提取可处理的正文', async () => {
    const root = join(dir, 'root')
    const filenames = Array.from({ length: 501 }, (_, index) => `附件-${index}.txt`)
    for (const name of filenames) await touch(root, name, '本次作业要求完成路由配置')
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const { items } = service.listProposals(task.id, { limit: 1000 })
    assert.equal(items.length, filenames.length)
    assert.ok(items.every((item) => item.topic === null && item.keywords.includes('作业') && item.snippet === '本次作业要求完成路由配置'))
  })

  it('PDF 文字层可使文件名无关键词的文档归入书籍', {
    skip: !existsSync(join(process.env.FOLIOMIND_PDFJS_DIR ?? 'D:/tools/folio-pdf-runtime/node_modules/pdfjs-dist', 'legacy/build/pdf.mjs')),
  }, async () => {
    const root = join(dir, 'root')
    await touch(root, '近代转型.pdf', makeTextPdf('History Press Publisher. ISBN 9781234567890'))
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.match(proposal!.targetPath, /书籍/)
    assert.match(proposal!.snippet, /ISBN 9781234567890/)
  })

  it('文件名无关键词且正文只命中一项时保留片段并等待复核', async () => {
    const root = join(dir, 'root')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, '未命名文件.txt'), '本次作业要求完成路由配置与连通性测试', 'utf8')
    await writeFile(join(root, '随便.pdf'), 'x', 'utf8')

    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    const proposals = service.listProposals(task.id).items
    const text = proposals.find((item) => item.fileName === '未命名文件.txt')
    assert.ok(text)
    assert.equal(text.targetPath, join(root, '未归类', '未命名文件.txt'))
    assert.match(text.reason, /正文仅命中关键词「作业」.*复核/)
    assert.equal(text.confidenceTier, 'low')
    assert.ok(text.snippet.includes('路由配置'), '正文片段应写入建议，供预览核对')

    const pdf = proposals.find((item) => item.fileName === '随便.pdf')
    assert.ok(pdf)
    assert.match(pdf.reason, /PDF 正文未解析/)
  })
})
