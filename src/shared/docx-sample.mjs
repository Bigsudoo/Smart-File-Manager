import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { constants, createInflateRaw } from 'node:zlib'

const CHUNK = 16 * 1024
const MAX_DIRECTORY = 1024 * 1024
const MAX_STYLE = 96 * 1024
const MAX_BODY_INPUT = 512 * 1024
const MAX_BODY_XML = 512 * 1024
const SCAN_AHEAD = 96 * 1024
const TIMEOUT_MS = 2_400
const BODY = 'word/document.xml'
const STYLES = 'word/styles.xml'
const GENERIC_LINES = /^(?:目录|封面|正文|摘要|标题|结论|引言|附录|contents|abstract|introduction|conclusion|第\s*\d+\s*页)[\s:：.]*$/iu
const NUMBERED_HEADING = /^(?:第[一二三四五六七八九十百\d]+[章节篇部]|(?:\d{1,2}\.){1,3}\d{0,2}[、\s])\s*\p{L}/u
const XML_ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]])

class SampleError extends Error {}

async function readAt(file, position, length, signal) {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    signal.throwIfAborted()
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset)
    if (!bytesRead) throw new SampleError('文件内容不完整')
    offset += bytesRead
  }
  signal.throwIfAborted()
  return buffer
}

async function docxDirectory(file, size, signal) {
  // ZIP 文件名和偏移位于尾部索引。图片和附件的数据不会进入读取范围。
  const tailStart = Math.max(0, size - (65_535 + 22))
  const tail = await readAt(file, tailStart, size - tailStart, signal)
  for (let end = tail.length - 22; end >= 0; end -= 1) {
    if (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length) continue
    const count = tail.readUInt16LE(end + 10)
    const length = tail.readUInt32LE(end + 12)
    const start = tail.readUInt32LE(end + 16)
    if (tail.readUInt32LE(end + 4) !== 0 || count !== tail.readUInt16LE(end + 8)) {
      throw new SampleError('遇到多卷 ZIP')
    }
    if (length > MAX_DIRECTORY || start + length > tailStart + end) throw new SampleError('ZIP 目录超限或结构损坏')
    const directory = await readAt(file, start, length, signal)
    const entries = new Map()
    let cursor = 0
    for (let index = 0; index < count; index += 1) {
      if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== 0x02014b50) {
        throw new SampleError('ZIP 目录结构损坏')
      }
      const nameStart = cursor + 46
      const nameEnd = nameStart + directory.readUInt16LE(cursor + 28)
      const name = directory.toString('utf8', nameStart, nameEnd)
      const next = nameEnd + directory.readUInt16LE(cursor + 30) + directory.readUInt16LE(cursor + 32)
      if (next > directory.length) throw new SampleError('ZIP 条目结构损坏')
      if (name === BODY || name === STYLES) {
        if (entries.has(name)) throw new SampleError('ZIP 正文条目重复')
        entries.set(name, {
          flags: directory.readUInt16LE(cursor + 8),
          method: directory.readUInt16LE(cursor + 10),
          size: directory.readUInt32LE(cursor + 20),
          position: directory.readUInt32LE(cursor + 42),
          boundary: start,
        })
      }
      cursor = next
    }
    return entries
  }
  throw new SampleError('文件加密、损坏或不是标准 DOCX')
}

async function* readChunks(file, start, length, signal) {
  for (let offset = 0; offset < length; offset += CHUNK) {
    yield await readAt(file, start + offset, Math.min(CHUNK, length - offset), signal)
  }
}

async function* readXml(file, entry, inputLimit, outputLimit, signal) {
  if (entry.flags & 1) throw new SampleError('文档已加密')
  if (![0, 8].includes(entry.method)) throw new SampleError('正文压缩格式不支持')
  if (entry.position + 30 > entry.boundary) throw new SampleError('正文位置无效')
  const header = await readAt(file, entry.position, 30, signal)
  if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(8) !== entry.method) {
    throw new SampleError('正文头不匹配')
  }
  if (header.readUInt16LE(6) & 1) throw new SampleError('文档已加密')
  const start = entry.position + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
  if (start + entry.size > entry.boundary) throw new SampleError('正文数据范围无效')
  const length = Math.min(inputLimit, entry.size)
  if (!length) return

  const input = Readable.from(readChunks(file, start, length, signal), { objectMode: false, highWaterMark: CHUNK, signal })
  const decoder = entry.method === 8 ? createInflateRaw({
    chunkSize: CHUNK,
    ...(length < entry.size ? { finishFlush: constants.Z_SYNC_FLUSH } : {}),
  }) : null
  const output = decoder ?? input
  if (decoder) input.on('error', (error) => decoder.destroy(error)).pipe(decoder)
  const utf8 = new StringDecoder('utf8')
  let remaining = outputLimit
  try {
    for await (const chunk of output) {
      signal.throwIfAborted()
      const sample = chunk.subarray(0, remaining)
      remaining -= sample.length
      yield utf8.write(sample)
      if (!remaining) return
    }
    yield utf8.end()
  } finally {
    input.destroy()
    decoder?.destroy()
  }
}

const PREFIX = '(?:[\\w.-]+:)?'
const tag = (name) => new RegExp('<' + PREFIX + name + '(?=[\\s/>])[^>]*>', 'iu')
const attr = (tagText, name) => tagText?.match(new RegExp('(?:^|\\s)' + PREFIX + name + '\\s*=\\s*["\\x27]([^"\\x27]+)["\\x27]', 'iu'))?.[1]

function decodeXml(text) {
  return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (match, code) => {
    if (!code.startsWith('#')) return XML_ENTITIES.get(code) ?? match
    const radix = code[1]?.toLowerCase() === 'x' ? 16 : 10
    const point = Number.parseInt(code.slice(radix === 16 ? 2 : 1), radix)
    return point >= 32 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : ' '
  })
}

function readStyles(xml) {
  const stylePattern = new RegExp('(<'+ PREFIX + 'style(?=[\\s>])[^>]*>)([\\s\\S]*?)</' + PREFIX + 'style\\s*>', 'giu')
  const styles = new Map()
  for (const [, definition, inner] of xml.matchAll(stylePattern)) {
    const key = attr(definition, 'styleId')
    if (!key || attr(definition, 'type') !== 'paragraph') continue
    styles.set(key, {
      outline: attr(inner.match(tag('outlineLvl'))?.[0], 'val'),
      name: attr(inner.match(tag('name'))?.[0], 'val'),
      parent: attr(inner.match(tag('basedOn'))?.[0], 'val'),
    })
  }
  return styles
}

function isHeading(paragraph, styles) {
  const direct = attr(paragraph.match(tag('outlineLvl'))?.[0], 'val')
  if (direct !== undefined) return /^[0-8]$/.test(direct)
  let styleId = attr(paragraph.match(tag('pStyle'))?.[0], 'val')
  for (let depth = 0; styleId && depth < 16; depth += 1) {
    const style = styles.get(styleId)
    if (style?.outline !== undefined) return /^[0-8]$/.test(style.outline)
    if (/^(?:heading|toc|标题|目錄|目录)\s*[1-9]$|^(?:title|标题)$/iu.test(styleId) ||
        /^(?:heading|toc|标题|目錄|目录)\s*[1-9]$|^(?:title|标题)$/iu.test(style?.name ?? '')) return true
    styleId = style?.parent
  }
  return false
}

function paragraphText(xml, maxChars) {
  const runs = new RegExp('<' + PREFIX + 't(?=[\\s>])[^>]*>([^<]*)|<' + PREFIX + '(?:tab|br)(?=[\\s/>])[^>]*>', 'giu')
  let text = ''
  for (const [, run] of xml.matchAll(runs)) {
    text += run === undefined ? ' ' : decodeXml(run.slice(0, maxChars * 4))
    if (text.length >= maxChars * 2) break
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, maxChars)
}

async function collectBody(file, entry, styles, maxChars, signal, withEvidence) {
  const paragraph = new RegExp('<' + PREFIX + 'p(?=[\\s>])[^>]*>([\\s\\S]*?)</' + PREFIX + 'p\\s*>', 'giu')
  const row = '<' + PREFIX + 'tr(?=[\\s>])[^>]*>([\\s\\S]*?)</' + PREFIX + 'tr\\s*>'
  const block = new RegExp(row + '|' + paragraph.source + '|(<' + PREFIX + 'tr(?=[\\s>]))', 'giu')
  const cell = new RegExp('<' + PREFIX + 'tc(?=[\\s>])[^>]*>([\\s\\S]*?)</' + PREFIX + 'tc\\s*>', 'giu')
  const headings = new Set()
  const paragraphs = new Set()
  const perParagraph = Math.max(1, Math.ceil(maxChars / 3))
  let rest = ''
  let read = 0
  let bodyLength = 0
  let foundBody = false
  let previewComplete = false
  const evidence = []
  let evidenceLength = 0
  const evidenceBudget = 2400
  function addEvidence(text) {
    if (!text.trim() || evidenceLength + text.length + 1 > evidenceBudget) return
    evidence.push(text)
    evidenceLength += text.length + 1
  }
  function addParagraph(xml, recordEvidence = withEvidence) {
    const text = paragraphText(xml, withEvidence ? Math.max(maxChars, 600) : maxChars)
    if (recordEvidence) addEvidence(text)
    if (previewComplete) return
    if (!/\p{L}/u.test(text) || GENERIC_LINES.test(text)) return
    if (headings.size < 8 && (isHeading(xml, styles) || (text.length <= 70 && NUMBERED_HEADING.test(text)))) headings.add(text)
    else if (bodyLength < maxChars && !paragraphs.has(text)) {
      paragraphs.add(text)
      bodyLength += Math.min(text.length, perParagraph)
    }
  }
  for await (const chunk of readXml(file, entry, MAX_BODY_INPUT, MAX_BODY_XML, signal)) {
    read += chunk.length
    rest += chunk
    if (!foundBody) {
      if (!tag('document').test(rest) || !tag('body').test(rest)) continue
      foundBody = true
    }
    let processed = 0
    for (const match of rest.matchAll(withEvidence ? block : paragraph)) {
      // 行元素尚未结束时留在缓冲区，不把它的单元格当成独立段落。
      if (withEvidence && match[3]) break
      if (withEvidence && match[1] !== undefined) {
        addEvidence([...match[1].matchAll(cell)].map(item =>
          [...item[1].matchAll(paragraph)].map(p => paragraphText(p[1], 400)).join(' ')).join('\t'))
        for (const p of match[1].matchAll(paragraph)) addParagraph(p[1], false)
      } else addParagraph(withEvidence ? match[2] : match[1])
      processed = match.index + match[0].length
    }
    rest = rest.slice(processed)
    if ((headings.size >= 2 && bodyLength >= 40) || (read >= SCAN_AHEAD && bodyLength >= maxChars)) previewComplete = true
    if (previewComplete && (!withEvidence || evidenceLength >= evidenceBudget - 200 || read >= SCAN_AHEAD)) break
  }
  if (!foundBody) throw new SampleError('正文 XML 结构不可识别')
  if (!headings.size && bodyLength < maxChars && rest) addParagraph(rest)
  const headerText = [...headings].join(' ').slice(0, paragraphs.size ? Math.ceil(maxChars / 2) : maxChars)
  const body = [...paragraphs].map((line) => paragraphs.size > 1 ? line.slice(0, perParagraph) : line)
  const text = [headerText, ...body].join(' ').trim().slice(0, maxChars)
  return { text, hasHeadings: headings.size > 0, evidenceText: evidence.join('\n') }
}

/** 有界 DOCX 取样。压缩字节、解压字节和最终文本分别限量。 */
export async function sampleDocx(path, maxChars, withEvidence = false) {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const entries = await docxDirectory(file, size, signal)
    const body = entries.get(BODY)
    if (!body) throw new SampleError('没有可用的正文部件')
    let stylesXml = ''
    const stylePart = entries.get(STYLES)
    if (stylePart) {
      try {
        for await (const chunk of readXml(file, stylePart, MAX_STYLE, MAX_STYLE, signal)) stylesXml += chunk
      } catch {
        signal.throwIfAborted()
        // 自定义样式不可读时，正文仍可按直接设置的大纲级别或普通段落取样。
      }
    }
    const { text, hasHeadings, evidenceText } = await collectBody(file, body, readStyles(stylesXml), maxChars, signal, withEvidence)
    if (!text) return { text: '', note: 'Word 正文未解析（在抽样范围内无可用文字）' }
    const note = hasHeadings ? '依据 Word 标题导航或目录取样'
      : size > 2_000_000 ? '依据 Word 正文抽样' : null
    return withEvidence ? { text, note, evidenceText } : { text, note }
  } catch (error) {
    const cause = signal.aborted ? '读取超时' : error instanceof SampleError ? error.message : '文件损坏或不可读'
    return { text: '', note: 'Word 正文未解析（' + cause + '）' }
  } finally {
    await file.close()
  }
}
