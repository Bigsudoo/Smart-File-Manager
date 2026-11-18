/**
 * 正文抽取与"正文参与分类"（FR-04/06）。
 * - 文本 / docx / pptx 抽正文；PDF 明确标注未解析；
 * - 扫描时正文关键词会参与分类，并写进建议片段（预览与发送预览可核对）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { extractText } from '../src/shared/text-extract.mjs'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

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

  it('PDF 不伪造正文，返回明确 note', async () => {
    const file = join(dir, 'a.pdf')
    await writeFile(file, 'not really pdf', 'utf8')
    const result = await extractText(file)
    assert.equal(result.text, '')
    assert.match(result.note ?? '', /PDF 正文未解析/)
  })
})

describe('正文参与分类', () => {
  it('文件名无关键词但正文含关键词时按正文归类，并写入片段', async () => {
    const root = join(dir, 'root')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, '未命名文件.txt'), '本实验完成路由配置与连通性测试', 'utf8')
    await writeFile(join(root, '随便.pdf'), 'x', 'utf8')

    const task = await service.createTask({ rangeRoots: [root] })
    await scanAndWait(service, task.id)
    const proposals = service.listProposals(task.id).items
    const text = proposals.find((item) => item.fileName === '未命名文件.txt')
    assert.ok(text)
    assert.match(text.targetPath, /实验报告/)
    assert.match(text.reason, /正文包含「实验」/)
    assert.ok(text.snippet.includes('路由配置'), '正文片段应写入建议，供预览核对')

    const pdf = proposals.find((item) => item.fileName === '随便.pdf')
    assert.ok(pdf)
    assert.match(pdf.reason, /PDF 正文未解析/)
  })
})
