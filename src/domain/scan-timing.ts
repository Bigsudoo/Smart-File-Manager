import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

type Stage = 'enumeration' | 'text' | 'classification' | 'placement'
type RequestKind = 'classification' | 'grouping' | 'embedding' | 'modelList'
type TextSkip = 'name' | 'format' | 'limit' | 'unreadable'

interface ModelRequestTiming {
  kind: RequestKind
  model: string
  items: number
  startOffsetMs: number
  wallMs?: number
  status?: number
  loadMs?: number
  outputTokens?: number
}

interface DirectoryGroupTiming {
  dir: string
  members: number
  reused: number
  disagreementFallback: number
  unavailableFallback: number
  rejectedFallback: number
}

const context = new AsyncLocalStorage<ScanTiming>()
const rounded = (ms: number) => Math.round(ms * 1000) / 1000

function ollamaPs(baseUrl: string): Promise<string> {
  const env = { ...process.env, OLLAMA_HOST: new URL(baseUrl).origin }
  return new Promise((resolve) => {
    execFile('ollama', ['ps'], { env, timeout: 2000, windowsHide: true }, (error, stdout, stderr) => {
      resolve((error ? stderr || error.message : stdout).trimEnd())
    })
  })
}

function requestSummary(requests: ModelRequestTiming[]) {
  return { count: requests.length, sumMs: rounded(requests.reduce((sum, request) => sum + (request.wallMs ?? 0), 0)) }
}

export class ScanTiming {
  private readonly started = performance.now()
  private stage: { name: Stage; start: number } | undefined
  private readonly stages: Record<Stage, number> = { enumeration: 0, text: 0, classification: 0, placement: 0 }
  private ruleMs = 0
  private groupingMs = 0
  private files = 0
  private hashes = 0
  private textFiles = 0
  private textNoContent = 0
  private textFileMs = 0
  private readonly textSkips: Record<TextSkip, number> = { name: 0, format: 0, limit: 0, unreadable: 0 }
  private readonly requests: ModelRequestTiming[] = []
  private directoryGroups?: DirectoryGroupTiming[]

  recordDirectoryGroups(groups: DirectoryGroupTiming[]): void {
    this.directoryGroups = groups
  }

  setStage(name?: Stage): void {
    const now = performance.now()
    if (this.stage) this.stages[this.stage.name] += now - this.stage.start
    this.stage = name ? { name, start: now } : undefined
  }

  enumerated(files: number, mediaFallbacks: number): void {
    this.files = files
    this.skipText('format', mediaFallbacks)
  }

  hashed(): void { this.hashes += 1 }

  timeRule(): () => void {
    const start = performance.now()
    return () => {
      const duration = performance.now() - start
      this.ruleMs += duration
      if (this.stage) this.stages[this.stage.name] -= duration
    }
  }

  skipText(reason: TextSkip, count = 1): void { this.textSkips[reason] += count }

  timeTextFile(): (hasText: boolean) => void {
    const start = performance.now()
    return (hasText) => {
      this.textFiles += 1
      this.textFileMs += performance.now() - start
      if (!hasText) this.textNoContent += 1
    }
  }

  timeGrouping(): () => void {
    const start = performance.now()
    return () => { this.groupingMs += performance.now() - start }
  }

  timeRequest(kind: RequestKind, model: string, items: number): (status?: number, metadata?: unknown) => void {
    const start = performance.now()
    const request: ModelRequestTiming = { kind, model, items, startOffsetMs: rounded(start - this.started) }
    this.requests.push(request)
    return (status, metadata) => {
      request.wallMs = rounded(performance.now() - start)
      request.status = status
      const body = metadata as { load_duration?: unknown; usage?: { completion_tokens?: unknown } } | undefined
      if (typeof body?.load_duration === 'number') request.loadMs = rounded(body.load_duration / 1_000_000)
      if (typeof body?.usage?.completion_tokens === 'number') request.outputTokens = body.usage.completion_tokens
    }
  }

  report(taskId: string, before: string) {
    this.setStage()
    const inference = this.requests.filter(({ kind }) => kind !== 'modelList')
    const first = inference[0]
    const resident = before.startsWith('NAME') && first
      ? before.split(/\r?\n/u).slice(1).some((line) => line.trim().split(/\s+/u)[0] === first.model) : undefined
    const firstInference = first ? { ...first, loadIncluded: first.loadMs !== undefined ? 'reported-by-server'
      : resident === undefined ? 'unknown' : resident ? 'resident-before-scan' : 'cold-model-interval' } : undefined
    const firstEnded = first?.wallMs === undefined ? Infinity : first.startOffsetMs + first.wallMs
    // 同一冷启动期间已经开始的请求也可能在等待模型加载。
    const warmed = inference.slice(1).filter(({ kind, model, status, startOffsetMs }) =>
      kind === first?.kind && model === first?.model && status === 200 && startOffsetMs >= firstEnded)
    const warmSummary = requestSummary(warmed)
    return {
      taskId, completedAt: new Date().toISOString(), scanWallMs: rounded(performance.now() - this.started),
      enumeration: { wallMs: rounded(this.stages.enumeration), files: this.files, hashes: this.hashes },
      text: { wallMs: rounded(this.stages.text), attempted: this.textFiles, noContent: this.textNoContent,
        averageFileMs: this.textFiles ? rounded(this.textFileMs / this.textFiles) : null,
        skipped: Object.values(this.textSkips).reduce((sum, count) => sum + count, 0), skipReasons: this.textSkips },
      rules: { wallMs: rounded(this.ruleMs) },
      model: { wallMs: rounded(this.stages.classification), ...requestSummary(this.requests.filter(({ kind }) => kind === 'classification')) },
      grouping: { wallMs: rounded(this.groupingMs), ...requestSummary(this.requests.filter(({ kind }) => kind === 'grouping')) },
      placement: { wallMs: rounded(this.stages.placement - this.groupingMs) },
      requests: this.requests, firstInference,
      ...(this.directoryGroups && { directoryGroups: this.directoryGroups }),
      laterSameModelAndKind: { ...warmSummary, averageMs: warmSummary.count ? rounded(warmSummary.sumMs / warmSummary.count) : null },
    }
  }
}

export function scanTiming(): ScanTiming | undefined { return context.getStore() }

export function timingEnabled(): boolean { return process.env.FOLIOMIND_TIMING === '1' }

export async function runTimedScan(taskId: string, path: string, run: () => Promise<void>, baseUrl = 'http://127.0.0.1:11434'): Promise<void> {
  const snapshot = () => ollamaPs(baseUrl).catch((error) => String(error))
  const before = await snapshot()
  const timing = new ScanTiming()
  try {
    await context.run(timing, run)
  } finally {
    const record = timing.report(taskId, before)
    const after = await snapshot()
    const line = JSON.stringify({ ...record, ollamaPs: { before, after } })
    console.log(`[scan-timing] ${line}`)
    try {
      await mkdir(dirname(path), { recursive: true })
      await appendFile(path, `${line}\n`, 'utf8')
    } catch (error) {
      console.warn(`[scan-timing] 无法追加 ${path}：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
