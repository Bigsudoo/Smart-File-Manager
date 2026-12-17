/**
 * 正文抽取（纯 JS，供主线程回退与 parse worker 共用）。
 *
 * 支持文本与 Office 开放格式。PDF 使用独立的有时限 worker。
 */

import { open, readFile } from 'node:fs/promises'
import { inflateRawSync } from 'node:zlib'
import { sampleDocx } from './docx-sample.mjs'

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'log', 'xml', 'yaml', 'yml', 'ini', 'html', 'htm',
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
export function readZip(buffer, accepts) {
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
  const entryLimit = 2 * 1024 * 1024
  let remaining = 6 * 1024 * 1024
  let cursor = directoryOffset
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) break
    const method = buffer.readUInt16LE(cursor + 10)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const expandedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength

    if (!accepts(name) || ![0, 8].includes(method) || expandedSize > Math.min(entryLimit, remaining)) continue
    if (localOffset + 30 > buffer.length) continue
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) continue
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(dataStart, dataStart + compressedSize)
    try {
      const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.min(entryLimit, remaining) })
      if (data.length !== expandedSize) continue
      entries.set(name, data)
      remaining -= data.length
      if (remaining === 0) break
    } catch {
      // 单个条目损坏不影响其它条目。
    }
  }
  return entries
}

export function stripXml(xml) {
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

/** 不把 PDF 字体映射产生的控制码、替代字符和私用字形当正文（FR-06）。 */
export function assessPdfText(text) {
  const abnormal = /[\u0000-\u0008\u000B\u000E-\u001F\u007F-\u009F\uFFFD\p{Co}]/gu
  if ((text.match(abnormal)?.length ?? 0) >= 2) {
    return { snippet: '', note: 'PDF 文字层疑似乱码', needsOcr: true }
  }
  const snippet = normalize(text.replace(abnormal, ''), 400)
  if (/\p{L}.*\p{L}/u.test(snippet)) return { snippet, note: null }
  return { snippet: '', note: '抽查页面无可用文字层', needsOcr: true }
}

function spreadsheetText(entries, maxChars, preserveRows = false) {
  const workbook = entries.get('xl/workbook.xml')?.toString('utf8') ?? ''
  let text = [...workbook.matchAll(/<sheet\s[^>]*\bname="([^"]*)"/g)]
    .slice(0, 3).map((match) => stripXml(match[1])).join(preserveRows ? '\n' : ' ')
  const strings = [...(entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '').matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)]
    .map((match) => stripXml(match[1]))
  const sheets = [...entries.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort()
  for (const sheet of sheets.slice(0, 2)) {
    const xml = entries.get(sheet).toString('utf8')
    let rows = preserveRows ? xml.matchAll(/<row(?=\s|>)[^>]*>([\s\S]*?)<\/row>/g) : [][Symbol.iterator]()
    let row = rows.next()
    if (row.done) {
      rows = [[null, xml]][Symbol.iterator]()
      row = rows.next()
    }
    for (; !row.done; row = rows.next()) {
      if (preserveRows && text) text += '\n'
      let cellIndex = 0
      for (const match of row.value[1].matchAll(/<c(?=\s|>)([^>]*)>([\s\S]*?)<\/c>/g)) {
        const value = match[2].match(/<v>([^<]*)<\/v>/)?.[1] ?? ''
        const cell = /\bt="s"/.test(match[1]) && /^\d+$/.test(value) ? strings[Number(value)] ?? ''
          : /\bt="inlineStr"/.test(match[1]) ? stripXml(match[2])
          : preserveRows ? stripXml(value) : ''
        if (preserveRows) text += (cellIndex++ > 0 ? '\t' : '') + cell
        else if (cell) text += ' ' + cell
        if (text.length >= maxChars) return preserveRows ? text.slice(0, maxChars).trim() : normalize(text, maxChars)
      }
    }
  }
  return preserveRows ? text.trim() : normalize(text, maxChars)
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
      const rawText = buffer.subarray(0, length).toString('utf8')
      return { text: normalize(rawText, maxChars), note: null,
        ...(options.withEvidence ? { evidenceText: rawText.trim().slice(0, 2400) } : {}) }
    } finally {
      await file.close()
    }
  }

  if (extension === 'docx') {
    return sampleDocx(path, maxChars, options.withEvidence)
  }

  if (extension === 'pptx') {
    const entries = readZip(await readFile(path), (entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry))
    const slides = [...entries.keys()]
      .filter((entry) => /^ppt\/slides\/slide\d+\.xml$/.test(entry))
      .sort((a, b) => Number(a.match(/slide(\d+)/)?.[1] ?? 0) - Number(b.match(/slide(\d+)/)?.[1] ?? 0))
    if (slides.length === 0) return { text: '', note: 'pptx 中未找到幻灯片正文' }
    const text = slides.map((entry) => stripXml(entries.get(entry).toString('utf8'))).join(' ')
    return { text: normalize(text, maxChars), note: null }
  }

  if (extension === 'xlsx') {
    const entries = readZip(await readFile(path), (entry) =>
      entry === 'xl/workbook.xml' || entry === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(entry))
    const text = spreadsheetText(entries, maxChars)
    return { text, note: text ? null : 'xlsx 中未提取到工作表文字',
      ...(options.withEvidence ? { evidenceText: spreadsheetText(entries, 2400, true) } : {}) }
  }

  if (extension === 'pdf') return { text: '', note: 'PDF 正文未解析（需由 PDF worker 处理）' }
  return { text: '', note: null }
}
