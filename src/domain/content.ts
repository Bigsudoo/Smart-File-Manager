/**
 * 正文片段抽取：优先 worker，失败回退主线程（与哈希 worker 同一策略）。
 * 输出只保留 400 字片段，避免把整篇正文留在数据库（NFR-S-05）。
 */

import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { extractText as extractTextInline } from '../shared/text-extract.mjs'

export interface SnippetResult {
  snippet: string
  note: string | null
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

/** 抽取正文片段；worker 不可用时回退主线程，绝不因为解析失败让扫描失败。 */
export async function extractSnippet(path: string): Promise<SnippetResult> {
  try {
    return await parseWorker.extract(path)
  } catch {
    try {
      const result = await extractTextInline(path)
      return { snippet: result.text.slice(0, 400), note: result.note }
    } catch {
      return { snippet: '', note: '正文读取失败' }
    }
  }
}
