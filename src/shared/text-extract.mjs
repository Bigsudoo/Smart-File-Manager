/**
 * 正文抽取（纯 JS，供主线程回退与 parse worker 共用）。
 *
 * 支持：文本类（txt/md/csv/json/html/代码…）、Word(.docx)、PowerPoint(.pptx)。
 * PDF 不做启发式解析（容易抽出乱码或伪造依据），明确返回 note，由上层标「需复核」。
 */

import { open, readFile } from 'node:fs/promises'
import { inflateRawSync } from 'node:zlib'

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'json', 'log', 'xml', 'yaml', 'yml', 'ini', 'html', 'htm',
  'js', 'ts', 'py', 'java', 'c', 'cpp', 'cs', 'go', 'rs', 'sql',
])

function extensionOf(name) {
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index + 1).toLowerCase()
}

export function isTextLike(name) {
  return TEXT_EXT.has(extensionOf(name))
}

/** 极简 ZIP 读取：按中心目录定位条目，支持 stored / deflate。 */
function readZip(buffer) {
  let eocd = -1
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd === -1) throw new Error('不是有效的 ZIP 文件')
  const count = buffer.readUInt16LE(eocd + 10)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)
  const entries = new Map()
  let cursor = directoryOffset
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength

    if (name.endsWith('/')) continue
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) continue
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    try {
      entries.set(name, method === 0 ? raw : inflateRawSync(raw))
    } catch {
      // 单个条目损坏不影响其它条目。
    }
  }
  return entries
}

function stripXml(xml) {
  return xml
    .replace(/<w:p[ >]/g, '\n<w:p ')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<a:t>/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalize(text, maxChars) {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars)
}

/**
 * 从文件中抽取正文文本。
 * @returns {{ text: string, note: string | null }} note 用于解释"为什么没有正文"。
 */
export async function extractText(path, options = {}) {
  const maxChars = options.maxChars ?? 4000
  const name = path.split(/[\\/]/).pop() ?? path
  const extension = extensionOf(name)

  if (TEXT_EXT.has(extension)) {
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.allocUnsafe(262144)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, null)
        if (bytesRead === 0) break
        length += bytesRead
      }
      return { text: normalize(buffer.subarray(0, length).toString('utf8'), maxChars), note: null }
    } finally {
      await file.close()
    }
  }

  if (extension === 'docx') {
    const entries = readZip(await readFile(path))
    const document = entries.get('word/document.xml')
    if (!document) return { text: '', note: 'docx 中未找到正文（可能为加密或损坏）' }
    return { text: normalize(stripXml(document.toString('utf8')), maxChars), note: null }
  }

  if (extension === 'pptx') {
    const entries = readZip(await readFile(path))
    const slides = [...entries.keys()]
      .filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry))
      .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1] ?? 0) - Number(b.match(/slide(\d+)/)?.[1] ?? 0))
    if (slides.length === 0) return { text: '', note: 'pptx 中未找到幻灯片正文' }
    const text = slides.map((entry) => stripXml(entries.get(entry).toString('utf8'))).join(' ')
    return { text: normalize(text, maxChars), note: null }
  }

  if (extension === 'pdf') {
    return { text: '', note: 'PDF 正文未解析（当前版本需人工确认，或等待云端模型）' }
  }

  return { text: '', note: null }
}
