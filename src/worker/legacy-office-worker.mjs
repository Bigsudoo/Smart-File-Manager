import { existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const bundled = fileURLToPath(new URL('../shared/legacy-office/node_modules/', import.meta.url))
const cfbMagic = Buffer.from('d0cf11e0a1b11ae1', 'hex')

function loadParser(name, toolDirectory) {
  const bundledPath = join(bundled, name)
  const parser = existsSync(join(bundledPath, 'package.json')) ? bundledPath : join('D:/tools', toolDirectory, 'node_modules', name)
  return existsSync(join(parser, 'package.json')) ? require(parser) : null
}

async function readBoundedFile() {
  const file = await open(workerData.path, 'r')
  try {
    const size = (await file.stat()).size
    if (size > workerData.maxBytes) return null
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return buffer.subarray(0, offset)
  } finally {
    await file.close()
  }
}

function workbookText(parser, input) {
  const book = parser.read(input, { type: 'buffer', sheetRows: 12, sheets: [0, 1], cellFormula: false, dense: false })
  const parts = []
  for (const title of book.SheetNames.slice(0, 2)) {
    const sheet = book.Sheets[title]
    if (!sheet?.['!ref']) continue
    const { s, e } = parser.utils.decode_range(sheet['!ref'])
    parts.push(title)
    for (let row = s.r; row <= Math.min(e.r, s.r + 11); row += 1) {
      for (let col = s.c; col <= Math.min(e.c, s.c + 9); col += 1) {
        const cell = sheet[parser.utils.encode_cell({ r: row, c: col })]
        if (typeof cell?.v === 'string') parts.push(cell.v.slice(0, 400))
      }
    }
  }
  return parts.join(' ')
}

async function extract() {
  const isWord = extname(workerData.path).toLowerCase() === '.doc'
  const parser = isWord ? loadParser('word-extractor', 'folio-legacy-word') : loadParser('@e965/xlsx', 'folio-legacy-sheet')
  if (!parser) return { snippet: '', note: '旧版 Office 正文未解析（本机组件不可用）' }
  const input = await readBoundedFile()
  if (input === null) return { snippet: '', note: '旧版 Office 正文未解析（超过 2 MB 读取上限）' }
  const compound = input.subarray(0, cfbMagic.length).equals(cfbMagic)
  const rawBiff = input.length > 4 && [0x0009, 0x0209, 0x0409, 0x0809].includes(input.readUInt16LE(0))
  if (!compound && (isWord || !rawBiff)) {
    return { snippet: '', note: '旧版 Office 正文未解析（内容与扩展名不符）' }
  }
  const text = isWord ? (await new parser().extract(input)).getBody() : workbookText(parser, input)
  const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 400)
  return { snippet, note: snippet ? null : '旧版 Office 文档未提取到可用文字' }
}

try {
  parentPort.postMessage(await extract())
} catch {
  parentPort.postMessage({ snippet: '', note: '旧版 Office 正文未解析（文件可能加密、损坏或不可读）' })
}
