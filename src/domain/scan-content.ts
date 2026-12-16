import { extname } from 'node:path'
import { isTextLike } from '../shared/text-extract.mjs'
import { analyzeRuleMatches } from './classify.ts'
import { extractPdfOcr, extractPdfText, extractSnippet, OFFICE_MAX_BYTES, PDF_MAX_BYTES, type SnippetResult } from './content.ts'
import type { ScanControl } from './scan.ts'
import { scanTiming } from './scan-timing.ts'
import type { ScannedFile, ScanJob } from './types.ts'

type ParseJob = Pick<ScanJob, 'phase' | 'total' | 'processed' | 'currentPath'> & { control: ScanControl }

export async function collectScanSnippets(
  files: ScannedFile[], job: ParseJob, readPath: (path: string) => Promise<string | null>,
  includeRuleMatches = false,
): Promise<Map<string, SnippetResult>> {
  const snippets = new Map<string, SnippetResult>()
  const timing = scanTiming()
  const regular: ScannedFile[] = []
  const pdfs: ScannedFile[] = []
  for (const file of files) {
    if (file.fileType !== 'document' && file.fileType !== 'other') {
      timing?.skipText('format')
      continue
    }
    if (!includeRuleMatches && !analyzeRuleMatches(file).isAmbiguous) {
      timing?.skipText('name')
      snippets.set(file.absPath, { snippet: '', note: '文件名用途明确，本次跳过正文提取' })
      continue
    }
    const extension = extname(file.absPath).toLowerCase()
    if (extension === '.pdf') {
      pdfs.push(file)
      continue
    }
    const office = ['.doc', '.docx', '.xls', '.xlsx', '.pptx'].includes(extension)
    if (!office && !isTextLike(file.absPath)) {
      timing?.skipText('format')
      continue
    }
    if (office && extension !== '.docx' && file.size > OFFICE_MAX_BYTES) {
      timing?.skipText('limit')
      snippets.set(file.absPath, { snippet: '', note: 'Office 正文未解析（超过 2 MB 读取上限）' })
    } else {
      regular.push(file)
    }
  }
  const parseBatch = 8
  job.phase = 'parsing'
  job.total = regular.length + pdfs.length
  job.processed = 0
  job.currentPath = null

  for (let offset = 0; offset < regular.length; offset += parseBatch) {
    await job.control.checkpoint()
    const batch = regular.slice(offset, offset + parseBatch)
    await Promise.all(batch.map(async (file) => {
      const path = await readPath(file.absPath)
      if (!path) {
        timing?.skipText('unreadable')
        snippets.set(file.absPath, { snippet: '', note: '正文未解析（文件路径或权限已变化）' })
        return
      }
      const end = timing?.timeTextFile()
      const result = await extractSnippet(path)
      end?.(Boolean(result.snippet.trim()))
      snippets.set(file.absPath, result)
    }))
    job.processed += batch.length
  }

  for (const file of pdfs) {
    await job.control.checkpoint()
    let result: SnippetResult
    if (file.size > PDF_MAX_BYTES) {
      timing?.skipText('limit')
      result = { snippet: '', note: 'PDF 正文未解析（超过 64 MiB 读取上限）' }
    } else {
      const path = await readPath(file.absPath)
      if (!path) {
        timing?.skipText('unreadable')
        result = { snippet: '', note: 'PDF 正文未解析（文件路径或权限已变化）' }
      } else {
        const end = timing?.timeTextFile()
        const text = await extractPdfText(path, 3_000)
        result = text
        if (text.needsOcr) {
          const ocrPath = await readPath(path)
          if (ocrPath) {
            const ocr = await extractPdfOcr(ocrPath, 5_000)
            result = { ...ocr, note: [text.note, ocr.note].filter(Boolean).join('；') || null }
          } else {
            result = { snippet: '', note: '扫描件需复核（文件路径或权限已变化）' }
          }
        }
        end?.(Boolean(result.snippet.trim()))
      }
    }
    snippets.set(file.absPath, result)
    job.processed += 1
  }
  return snippets
}
