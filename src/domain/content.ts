/**
 * 正文片段抽取：以 worker 读取，纯文本在 worker 失效时可限量回退。
 * 输出只保留 400 字片段，避免把整篇正文留在数据库（NFR-S-05）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { extractText as extractTextInline, isTextLike } from '../shared/text-extract.mjs'

export interface SnippetResult {
  snippet: string
  note: string | null
}

export const PDF_MAX_BYTES = 64 * 1024 * 1024
const runFile = promisify(execFile)

/** PDF 文字层用独立 worker，能够中止单份超时或超内存的解析。 */
export function extractPdfText(path: string, timeout: number): Promise<SnippetResult & { needsOcr?: boolean }> {
  return new Promise<SnippetResult & { needsOcr?: boolean }>((resolve) => {
    const worker = new Worker(new URL('../worker/pdf-text-worker.mjs', import.meta.url), {
      workerData: { path, maxBytes: PDF_MAX_BYTES },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
      stdout: true,
      stderr: true,
    })
    // PDF.js 的渲染组件告警与文本提取无关，不写入主程序日志。
    worker.stdout.resume()
    worker.stderr.resume()
    const finish = (result: SnippetResult & { needsOcr?: boolean }) => {
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      finish({ snippet: '', note: 'PDF 正文未解析（文字层读取超时）' })
      void worker.terminate()
    }, timeout)
    worker.once('message', finish)
    worker.once('error', () => finish({ snippet: '', note: 'PDF 正文未解析（解析进程异常或超内存）' }))
    worker.once('exit', () => finish({ snippet: '', note: 'PDF 正文未解析（解析进程已退出）' }))
  }).catch(() => ({ snippet: '', note: 'PDF 正文未解析（无法启动本机解析进程）' }))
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
      worker.on('message', (message: { id?: number; text?: string; note?: string | null; error?: string }) => {
        const waiter = message.id === undefined ? undefined : this.waiters.get(message.id)
        if (!waiter) return
        this.waiters.delete(message.id!)
        if (message.error !== undefined) waiter.reject(new Error(message.error))
        else waiter.resolve({ snippet: String(message.text ?? '').slice(0, 400), note: message.note ?? null })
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

  async extract(path: string): Promise<SnippetResult> {
    const worker = this.ensure()
    if (!worker) throw new Error('正文 worker 不可用')
    worker.ref()
    const id = ++this.seq
    return new Promise<SnippetResult>((resolve, reject) => {
      this.waiters.set(id, { resolve, reject })
      worker.postMessage({ id, path })
    })
  }
}

const parseWorker = new ParseWorkerClient()

/** 抽取至少量正文。Office 解压仅允许在 worker 中执行（NFR-P-10）。 */
export async function extractSnippet(path: string): Promise<SnippetResult> {
  try {
    return await parseWorker.extract(path)
  } catch {
    if (!isTextLike(path)) return { snippet: '', note: '正文未解析（本机解析进程不可用）' }
    try {
      const result = await extractTextInline(path, { maxChars: 400 })
      return { snippet: result.text.slice(0, 400), note: result.note }
    } catch {
      return { snippet: '', note: '正文读取失败' }
    }
  }
}
