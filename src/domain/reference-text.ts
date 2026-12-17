/** FR-06：区分文件自身的正文和它登记、索引或引用的其他文件。 */
const FILE_FIELD = /^(?:relative[ _-]?path|full[ _-]?path|file[ _-]?(?:name|path|url)|document[ _-]?(?:name|path|url)|path|filename|filepath|文件(?:名|名称|路径|地址|链接)|相对路径|绝对路径|文档(?:名|名称|路径|链接)|附件(?:名|名称|路径|链接))$/iu
const ITEM_FIELD = /^(?:name|title|link|url|名称|标题|链接|资料名称|材料名称|条目名称)$/iu
const META_FIELD = /^(?:expected[ _-]?category|filing[ _-]?type|categor(?:y|ies)|class(?:ification)?|label|tags?|type|notes?|description|remarks?|summary|size|modified(?:[ _-]?at)?|sha(?:1|256)|checksum|分类|类别|标签|类型|说明|备注|摘要|描述|文件大小|大小|修改时间|校验值)$/iu
const FILE_MENTION = /[^\s|,，;"'“”‘’《》<>()[\]]+\.(?:docx?|xlsx?|pptx?|pdf|md|txt|csv|tsv|jsonl?|xml|html?|rtf|zip|7z|png|jpe?g|mp4)(?=$|[\s|,，;：:"'“”‘’《》<>()[\]。])/iu
const INDEX_TITLE = /^(?:#{1,6}[ \t]+)?(?:[^。；：:\r\n]{0,18}(?:文件|文档|附件|资料|材料|证据|语料|资源)(?:清单|目录|索引|列表|台账)|manifest|file[ _-]*(?:list|index|inventory)|document[ _-]*(?:list|index|inventory)|附件|引用文件)[：:]?$/iu
const REFERENCE_HEADING = /^(?:附件清单|附件列表|附件目录|引用文件|引用文档|相关文件|参考文件|参考资料|文件索引|文档索引|attachments|references|file index)[：:]?$/iu
const LIST_PREFIX = /^(?:[-*+]\s+|\d+[.)、]\s*|[\p{Script=Han}]{0,4}(?:参见|详见|引用|见附件|附件)[：:]?\s*)/iu
const INLINE_LINK = /!?\[[^\]\r\n]+\]\([^\r\n)]*\)/gu

interface Row { start: number; end: number; text: string }

function delimitedRows(text: string, delimiter: string): Row[] {
  if (delimiter === '|') return [...text.matchAll(/[^\r\n]+/gu)]
    .map(m => ({ start: m.index, end: m.index + m[0].length, text: m[0] }))
  const rows: Row[] = []
  let start = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') {
      if (quoted && text[i + 1] === '"') i++
      else if (quoted || i === start || text[i - 1] === delimiter) quoted = !quoted
    } else if (text[i] === '\n' && !quoted) {
      rows.push({ start, end: i, text: text.slice(start, i).trimEnd() })
      start = i + 1
    }
  }
  if (start < text.length) rows.push({ start, end: text.length, text: text.slice(start) })
  return rows
}

function fields(row: string, delimiter: string): string[] {
  const value = delimiter === '|' ? row.trim().replace(/^\||\|$/gu, '') : row
  const result: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (char === '"' && (quoted || !current.trim())) {
      if (quoted && value[i + 1] === '"') { current += '"'; i++ }
      else quoted = !quoted
    } else if (char === delimiter && !quoted) {
      result.push(current.trim().normalize('NFKC'))
      current = ''
    } else current += char
  }
  result.push(current.trim().normalize('NFKC'))
  return result
}

export function protectDocumentReferences(snapshot: string): { text: string; referenceOnly: boolean } {
  if (!snapshot.trim()) return { text: snapshot, referenceOnly: false }
  const spans: { start: number; end: number }[] = []
  const lines = [...snapshot.matchAll(/[^\r\n]+/gu)].map(m => ({ start: m.index, end: m.index + m[0].length, text: m[0] }))
  for (const delimiter of [',', '\t', ';', '|']) {
    if (!snapshot.includes(delimiter)) continue
    const rows = delimitedRows(snapshot, delimiter)
    for (let i = 0; i < rows.length; i++) {
      const headers = fields(rows[i]!.text, delimiter)
      const strongColumn = headers.findIndex(header => FILE_FIELD.test(header))
      const weakColumn = headers.findIndex(header => ITEM_FIELD.test(header))
      const next = rows[i + 1]
      const afterSeparator = next && fields(next.text, delimiter).every(cell => /^:?-{2,}:?$/u.test(cell)) ? i + 2 : i + 1
      const firstData = rows[afterSeparator]?.text ?? ''
      const explicit = strongColumn >= 0 && (headers.some(header => META_FIELD.test(header)) || FILE_MENTION.test(firstData))
      const generic = weakColumn >= 0 && headers.some(header => META_FIELD.test(header)) && FILE_MENTION.test(firstData)
      if (!explicit && !generic) continue
      let end = rows[i]!.end
      let j = afterSeparator
      for (; j < rows.length; j++) {
        const row = rows[j]!
        const cells = fields(row.text, delimiter)
        // 有界抽样可在最后一条记录中截断。文件列仍可核验时把残余字段一并排除。
        const lastPartial = j === rows.length - 1 && row.end === snapshot.length &&
          cells.length < headers.length && FILE_MENTION.test(cells[strongColumn >= 0 ? strongColumn : weakColumn] ?? '')
        if (!row.text.trim() || (!lastPartial && cells.length !== headers.length)) break
        end = row.end
      }
      spans.push({ start: rows[i]!.start, end })
      i = Math.max(i, j - 1)
    }
    // 无表头的导出清单也常见。要求有连续的同列记录，避免把普通逗号分句当成索引。
    for (let i = 0; i + 1 < rows.length; i++) {
      const first = fields(rows[i]!.text, delimiter)
      if (first.length < 2) continue
      const fileColumn = first.findIndex(cell => FILE_MENTION.test(cell) && /\.[a-z\d]{2,6}$/iu.test(cell))
      if (fileColumn < 0) continue
      let j = i + 1
      while (j < rows.length) {
        const row = fields(rows[j]!.text, delimiter)
        if (row.length !== first.length || !FILE_MENTION.test(row[fileColumn] ?? '') ||
            !/\.[a-z\d]{2,6}$/iu.test(row[fileColumn] ?? '')) break
        j++
      }
      if (j === i + 1) continue
      spans.push({ start: rows[i]!.start, end: rows[j - 1]!.end })
      i = j - 1
    }
  }

  // JSON / NDJSON / XML 文件清单的字段是条目元数据，截断快照也能凭字段结构识别。
  const beginning = snapshot.trimStart()
  if (/^[{[<]/u.test(beginning)) {
    const keys = [...snapshot.matchAll(/"([^"\r\n]{1,48})"\s*:|<([\w-]+)>|\b([\w-]+)\s*=/gu)]
      .map(match => match[1] ?? match[2] ?? match[3] ?? '')
    if (keys.some(key => FILE_FIELD.test(key)) && (keys.some(key => META_FIELD.test(key)) || FILE_MENTION.test(snapshot))) {
      spans.push({ start: 0, end: snapshot.length })
    }
  }
  let section: number | undefined
  let lastSectionLine: Row | undefined
  let explicitSection = false
  for (const line of lines) {
    const trimmed = line.text.trim()
    const heading = /^(#{1,6})\s+(.+)/u.exec(trimmed)
    if (heading && section !== undefined && heading[1]!.length <= section) {
      section = undefined
      lastSectionLine = undefined
    }
    if (REFERENCE_HEADING.test(heading?.[2] ?? trimmed)) {
      section = heading?.[1]?.length ?? 6
      explicitSection = Boolean(heading)
      lastSectionLine = line
      spans.push(line)
      continue
    }
    if (section !== undefined && lastSectionLine && (explicitSection || !heading &&
      !/\r?\n[ \t]*\r?\n/u.test(snapshot.slice(lastSectionLine.end, line.start)))) {
      spans.push(line)
      lastSectionLine = line
      continue
    }
    if (section !== undefined) section = undefined
    if ((LIST_PREFIX.test(trimmed) || /^(?:文件名|文件路径|相对路径|附件名称)\s*[:：]/u.test(trimmed)) && FILE_MENTION.test(trimmed)) {
      spans.push(line)
    } else if (/^(?:[^\s]+[\\/])?[^\s]*\.[a-z\d]{2,5}(?:\s*|\s*[|｜；;–—-].*)$/iu.test(trimmed) && FILE_MENTION.test(trimmed)) {
      spans.push(line)
    }
  }
  for (const link of snapshot.matchAll(INLINE_LINK)) {
    if (FILE_MENTION.test(link[0])) spans.push({ start: link.index, end: link.index + link[0].length })
  }
  for (const quoted of snapshot.matchAll(/["“‘《`][^\r\n"”’》`]{2,120}["”’》`]/gu)) {
    if (FILE_MENTION.test(quoted[0].slice(1, -1))) spans.push({ start: quoted.index, end: quoted.index + quoted[0].length })
  }
  // YAML 序列中的引用条目与后续说明字段一起屏蔽。
  for (let i = 0; i < lines.length; i++) {
    const head = /^([ \t]*)-\s*([^:：]{1,40})[:：]\s*(.+)/u.exec(lines[i]!.text)
    if (!head || !FILE_FIELD.test(head[2]!.trim()) || !FILE_MENTION.test(head[3]!)) continue
    let end = lines[i]!.end
    let j = i + 1
    while (j < lines.length && (lines[j]!.text.match(/^[ \t]*/u)?.[0].length ?? 0) > head[1]!.length) {
      end = lines[j]!.end
      j++
    }
    spans.push({ start: lines[i]!.start, end })
    i = j - 1
  }
  for (const table of snapshot.matchAll(/<table\b[^>]*>[\s\S]*?<\/table\s*>/giu)) {
    const headers = [...table[0].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th\s*>/giu)]
      .map(cell => cell[1]!.replace(/<[^>]+>/gu, '').trim())
    if (headers.some(header => FILE_FIELD.test(header)) && (headers.some(header => META_FIELD.test(header)) || FILE_MENTION.test(table[0]))) {
      spans.push({ start: table.index, end: table.index + table[0].length })
    }
  }
  if (!spans.length) return { text: snapshot, referenceOnly: false }
  // 替换为等长的隔离字符，正文引文可以沿用原快照偏移；模式不得跨越隔离区。
  const chars = snapshot.split('')
  for (const { start, end } of spans) {
    for (let i = start; i < end; i++) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = '\0'
  }
  const text = chars.join('')
  const remaining = text.replace(/\0/g, '').replace(/<\/?(?:html|body|head|div|main|section)(?:\s[^>]*)?>/giu, '')
    .split(/\r?\n/u).map(line => line.trim()).filter(Boolean)
  return { text, referenceOnly: remaining.every(line => INDEX_TITLE.test(line) || /^[-*\s|:：]+$/u.test(line)) }
}
