/**
 * 正文片段抽取：以 worker 读取，纯文本在 worker 失效时可限量回退。
 * 输出只保留 400 字片段，避免把整篇正文留在数据库（NFR-S-05）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { extractText as extractTextInline, isTextLike } from '../shared/text-extract.mjs'

export interface SnippetResult {
  snippet: string
  note: string | null
  evidenceText?: string
  purposeSnippet?: string
  referenceOnly?: boolean
}

export const PDF_MAX_BYTES = 64 * 1024 * 1024
export const OFFICE_MAX_BYTES = 2_000_000
const runFile = promisify(execFile)
const DOCX_CACHE_LIMIT = 1024
const docxCache = new Map<string, { version: string; result: SnippetResult }>()

/** 用独立 worker 限制复杂格式的解析时间和 JS 堆内存。 */
function runSnippetWorker(
  script: string, label: string, timeout: number, workerData: { path: string; maxBytes?: number; withEvidence?: boolean },
): Promise<SnippetResult & { needsOcr?: boolean }> {
  return new Promise<SnippetResult & { needsOcr?: boolean }>((resolve) => {
    const worker = new Worker(new URL(`../worker/${script}`, import.meta.url), {
      workerData,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
      stdout: true,
      stderr: true,
    })
    // 解析器输出不写入主程序日志。
    worker.stdout.resume()
    worker.stderr.resume()
    const finish = (result: SnippetResult & { needsOcr?: boolean }) => {
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      finish({ snippet: '', note: `${label}未解析（读取超时）` })
      void worker.terminate()
    }, timeout)
    worker.once('message', finish)
    worker.once('error', () => finish({ snippet: '', note: `${label}未解析（解析进程异常或超内存）` }))
    worker.once('exit', () => finish({ snippet: '', note: `${label}未解析（解析进程已退出）` }))
  }).catch(() => ({ snippet: '', note: `${label}未解析（无法启动本机解析进程）` }))
}

export async function readPreview(path: string) {
  const ext = extname(path).slice(1).toLowerCase()
  const format = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp', 'pdf'].includes(ext) ? ext
    : ext === 'xlsx' || ext === 'csv' ? 'sheet' : 'text'
  const result = ['doc', 'xls'].includes(ext) ? await extractSnippet(path)
    : await runSnippetWorker('preview-worker.mjs', '文件预览', 6000, { path, maxBytes: 24 * 1024 * 1024 })
  return { format, content: result.snippet, note: result.note }
}

export function extractPdfText(path: string, timeout: number): Promise<SnippetResult & { needsOcr?: boolean }> {
  return runSnippetWorker('pdf-text-worker.mjs', 'PDF 正文', timeout, { path, maxBytes: PDF_MAX_BYTES })
}

/** Windows OCR 通过本机系统组件在独立进程中运行，仅返回抽样文字。 */
export async function extractPdfOcr(path: string, timeout: number): Promise<SnippetResult> {
  if (process.platform !== 'win32') return { snippet: '', note: '扫描件需复核（本机 OCR 不可用）' }
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const script = fileURLToPath(new URL('../worker/pdf-ocr.ps1', import.meta.url))
  try {
    const { stdout } = await runFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-InputPath', path], {
      timeout, windowsHide: true, maxBuffer: 16_384,
    })
    const result = JSON.parse(stdout) as { text: string; reason: string }
    const snippet = result.text.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, '')
      .replace(/\s+/g, ' ').trim().slice(0, 400)
    if (snippet) return { snippet, note: '依据本机 OCR 抽取的 PDF 前三页' }
    if (result.reason === 'size') return { snippet: '', note: '扫描件需复核（超过 64 MiB 读取上限）' }
    return {
      snippet: '',
      note: result.reason === 'language' ? '扫描件需复核（本机 OCR 语言不可用）' : '扫描件需复核（抽查页未识别到文字）',
    }
  } catch (error) {
    const timedOut = (error as { killed?: boolean }).killed
    return { snippet: '', note: timedOut ? '扫描件需复核（本机 OCR 超时）' : '扫描件需复核（本机 OCR 失败）' }
  }
}

class ParseWorkerClient {
  private worker: Worker | null = null
  private disabled = false
  private seq = 0
  private readonly waiters = new Map<number, { resolve: (result: SnippetResult) => void; reject: (error: Error) => void }>()

  private ensure(): Worker | null {
    if (this.disabled) return null
    if (process.env.FOLIOMIND_PARSE_WORKER === '0') {
      this.disabled = true
      return null
    }
    if (this.worker) return this.worker
    try {
      const url = new URL('../worker/parse-worker.mjs', import.meta.url)
      if (!existsSync(url)) {
        this.disabled = true
        return null
      }
      const worker = new Worker(url)
      worker.unref()
      worker.on('message', (message: { id?: number; text?: string; note?: string | null; error?: string; evidenceText?: string }) => {
        const waiter = message.id === undefined ? undefined : this.waiters.get(message.id)
        if (!waiter) return
        this.waiters.delete(message.id!)
        if (message.error !== undefined) waiter.reject(new Error(message.error))
        else waiter.resolve({ snippet: String(message.text ?? '').slice(0, 400), note: message.note ?? null,
          ...(message.evidenceText ? { evidenceText: message.evidenceText } : {}) })
        if (this.waiters.size === 0) this.worker?.unref()
      })
      const failAll = (reason: string) => {
        this.disabled = true
        for (const waiter of this.waiters.values()) waiter.reject(new Error(reason))
        this.waiters.clear()
        this.worker?.unref()
      }
      worker.on('error', (error) => failAll(`正文 worker 异常：${error.message}`))
      worker.on('exit', () => failAll('正文 worker 已退出'))
      this.worker = worker
      return worker
    } catch {
      this.disabled = true
      return null
    }
  }

  async extract(path: string, withEvidence = false): Promise<SnippetResult> {
    const worker = this.ensure()
    if (!worker) throw new Error('正文 worker 不可用')
    worker.ref()
    const id = ++this.seq
    return new Promise<SnippetResult>((resolve, reject) => {
      this.waiters.set(id, { resolve, reject })
      worker.postMessage({ id, path, kind: 'extractSnippet', withEvidence })
    })
  }
}

const parseWorker = new ParseWorkerClient()

async function docxVersion(path: string): Promise<{ key: string; large: boolean }> {
  const info = await stat(path, { bigint: true })
  return {
    key: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':'),
    large: info.size > BigInt(OFFICE_MAX_BYTES),
  }
}

/** 只缓存成功的短片段，跟随进程生命周期；文件改写或替换后重新读取。 */
async function readDocx(path: string, withEvidence: boolean): Promise<SnippetResult> {
  try {
    const { key, large } = await docxVersion(path)
    const cacheKey = JSON.stringify([path, withEvidence])
    const cached = docxCache.get(cacheKey)
    docxCache.delete(cacheKey)
    if (cached?.version === key) {
      docxCache.set(cacheKey, cached)
      return cached.result
    }
    const result = large
      ? await runSnippetWorker('docx-worker.mjs', 'Word 正文', 3_000, { path, withEvidence })
      : await parseWorker.extract(path, withEvidence)
    if (!result.snippet) return result
    if ((await docxVersion(path)).key !== key) return { snippet: '', note: 'Word 正文未解析（读取期间文件已变化）' }
    docxCache.set(cacheKey, { version: key, result })
    if (docxCache.size > DOCX_CACHE_LIMIT) docxCache.delete(docxCache.keys().next().value!)
    return result
  } catch {
    return { snippet: '', note: 'Word 正文未解析（文件不可读或本机解析进程不可用）' }
  }
}

/** 抽取至少量正文。Office 解压仅允许在 worker 中执行（NFR-P-10）。 */
export async function extractSnippet(path: string, withEvidence = false): Promise<SnippetResult> {
  const extension = extname(path).toLowerCase()
  if (extension === '.docx') return readDocx(path, withEvidence)
  if (extension === '.doc' || extension === '.xls') {
    return runSnippetWorker('legacy-office-worker.mjs', '旧版 Office 正文', 3_000, { path, maxBytes: OFFICE_MAX_BYTES })
  }
  try {
    return await parseWorker.extract(path, withEvidence)
  } catch {
    if (!isTextLike(path)) return { snippet: '', note: '正文未解析（本机解析进程不可用）' }
    try {
      const result = await extractTextInline(path, { maxChars: 400, withEvidence })
      return { snippet: result.text.slice(0, 400), note: result.note,
        ...(result.evidenceText ? { evidenceText: result.evidenceText } : {}) }
    } catch {
      return { snippet: '', note: '正文读取失败' }
    }
  }
}
