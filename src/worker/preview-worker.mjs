import { parentPort, workerData } from 'node:worker_threads'
import { open } from 'node:fs/promises'
import { extname } from 'node:path'
import { readZip, stripXml } from '../shared/text-extract.mjs'

const { path, maxBytes } = workerData
const ext = extname(path).toLowerCase()
const limit = 120000
function office(buffer) {
  const entries = readZip(buffer, name => /^(word\/document|ppt\/slides\/slide\d+|xl\/(?:sharedStrings|worksheets\/sheet\d+))\.xml$/.test(name))
  const strings = Array.from((entries.get('xl/sharedStrings.xml')?.toString() || '').matchAll(/<si\b[^>]*>[\s\S]*?<\/si>/g), m => stripXml(m[0]))
  let text = ''
  for (const name of [...entries.keys()].sort((a,b) => a.localeCompare(b, 'en', { numeric:true }))) {
    if (name.includes('sharedStrings')) continue
    const xml = entries.get(name).toString()
    if (name.startsWith('xl/')) {
      text += '工作表 ' + name.match(/\d+/)[0] + '\n'
      for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells = []
        for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const ref = cell[1].match(/\br="([A-Z]+)/)?.[1]
          const col = ref ? [...ref].reduce((n,c) => n*26 + c.charCodeAt(0)-64,0)-1 : cells.length
          const value = stripXml((cell[2] || '').replace(/<f\b[^>]*>[\s\S]*?<\/f>/g,''))
          if (col < 100) cells[col] = /\bt="s"/.test(cell[1]) ? strings[Number(value)] || '' : value
        }
        text += cells.join('\t') + '\n'
        if (text.length >= limit) return text
      }
    } else {
      if (name.startsWith('ppt/')) text += '\n幻灯片 ' + name.match(/\d+/)[0] + '\n'
      for (const p of xml.matchAll(/<(?:w|a):p\b[^>]*>[\s\S]*?<\/(?:w|a):p>/g)) {
        text += stripXml(p[0]) + '\n'
        if (text.length >= limit) return text
      }
    }
  }
  return text.trim()
}

async function preview() {
  const file = await open(path, 'r')
  try {
    const {size} = await file.stat()
    if (size > maxBytes) return { snippet:'', note:'文件超过 24 MB，请打开原文件查看。' }
    const buffer = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await file.read(buffer, offset, size - offset, offset)
      if (!bytesRead) throw new Error('文件已变化')
      offset += bytesRead
    }
    if (/^\.(pdf|jpe?g|png|webp|bmp|gif)$/.test(ext)) return { snippet:buffer.toString('base64'), note:null }
    let text = ''
    if (/^\.(txt|md|csv)$/.test(ext)) text = buffer.toString(size >= 2 && buffer.readUInt16LE(0) === 0xfeff ? 'utf16le' : 'utf8')
    if (/^\.(docx|xlsx|pptx)$/.test(ext)) text = office(buffer)
    return { snippet:text.slice(0,limit), note:text.length > limit ? '仅显示前 12 万字' : null }
  } finally { await file.close() }
}
parentPort.postMessage(await preview().catch(() => ({ snippet:'', note:'文件无法读取或解析' })))
