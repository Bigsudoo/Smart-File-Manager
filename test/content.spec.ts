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
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { extractSnippet } from '../src/domain/content.ts'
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

/** 构造最小 ZIP（stored 模式），用于 docx/pptx 解析测试。 */
function makeZip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name)
    const data = Buffer.from(content)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(0, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(0, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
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
    assert.ok(items.every((item) => item.topic === '作业' && item.snippet === '本次作业要求完成路由配置'))
  })

  it('PDF 文字层可使文件名无关键词的文档归入书籍', {
    skip: !existsSync(join(process.env.FOLIOMIND_PDFJS_DIR ?? 'D:/tools/folio-pdf-runtime/node_modules/pdfjs-dist', 'legacy/build/pdf.mjs')),
  }, async () => {
    const root = join(dir, 'root')
    await touch(root, '第五节 近代转型.pdf', makeTextPdf('History Press Publisher. ISBN 9781234567890'))
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.match(proposal!.targetPath, /书籍/)
    assert.match(proposal!.snippet, /ISBN 9781234567890/)
  })

  it('文件名无关键词但正文含关键词时按正文归类，并写入片段', async () => {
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
    assert.match(text.targetPath, /作业/)
    assert.match(text.reason, /正文包含「作业」/)
    assert.ok(text.snippet.includes('路由配置'), '正文片段应写入建议，供预览核对')

    const pdf = proposals.find((item) => item.fileName === '随便.pdf')
    assert.ok(pdf)
    assert.match(pdf.reason, /PDF 正文未解析/)
  })
})
