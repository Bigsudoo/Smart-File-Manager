import { existsSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'
import { assessPdfText } from '../shared/text-extract.mjs'

const bundled = fileURLToPath(new URL('../shared/pdfjs/', import.meta.url))
const runtime = existsSync(join(bundled, 'legacy/build/pdf.mjs'))
  ? bundled
  : process.env.FOLIOMIND_PDFJS_DIR ?? 'D:/tools/folio-pdf-runtime/node_modules/pdfjs-dist'
const modulePath = join(runtime, 'legacy/build/pdf.mjs')

async function readText() {
  if (!existsSync(modulePath)) {
    return { snippet: '', note: 'PDF 正文未解析（本机文字层组件不可用）' }
  }
  const file = await open(workerData.path, 'r')
  let data
  try {
    const size = (await file.stat()).size
    if (size > workerData.maxBytes) return { snippet: '', note: 'PDF 正文未解析（超过单文件读取上限）' }
    data = new Uint8Array(size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    data = data.subarray(0, offset)
  } finally {
    await file.close()
  }

  const { getDocument } = await import(pathToFileURL(modulePath).href)
  const loading = getDocument({
    data, isEvalSupported: false, disableFontFace: true, useSystemFonts: false,
    cMapUrl: join(runtime, 'cmaps') + '/', cMapPacked: true,
    standardFontDataUrl: join(runtime, 'standard_fonts') + '/',
  })
  try {
    const document = await loading.promise
    const last = Math.min(document.numPages, 4)
    let sample = ''
    let evidenceText = ''
    for (let pageNumber = 1; pageNumber <= last && sample.length < 400; pageNumber += 1) {
      const page = await document.getPage(pageNumber)
      const content = await page.getTextContent()
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue
        sample = `${sample} ${item.str}`.slice(0, 400)
        evidenceText = (evidenceText + item.str + (item.hasEOL ? '\n' : ' ')).slice(0, 400)
        if (sample.length === 400) break
      }
      page.cleanup()
    }
    const assessed = assessPdfText(sample)
    return assessed.snippet ? { ...assessed, evidenceText: evidenceText.trim() } : assessed
  } catch (error) {
    const reason = error?.name === 'PasswordException' ? '文档已加密' : '文档无法解码'
    return { snippet: '', note: `PDF 正文未解析（${reason}）` }
  } finally {
    await loading.destroy()
  }
}

try {
  parentPort.postMessage(await readText())
} catch {
  parentPort.postMessage({ snippet: '', note: 'PDF 正文未解析（本机读取失败）' })
}
