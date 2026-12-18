import { basename, extname, relative } from 'node:path'
import type { Database } from './db.ts'
import { DomainError } from './errors.ts'
import type { FileOps } from './file-ops.ts'
import { canOpenDocument, resolveOpenDocument } from './open-proposal.ts'
import { emptyExclusions } from './paths.ts'
import type { ProtectedPolicy } from './policy.ts'
import type { SearchIntent } from './search-intent.ts'
import { isNaturalSearchQuery, localSearchIntent } from './search-query.ts'
import { authorizedRoots, availableLocation, searchLocations, searchRows, type SearchRow } from './search-location.ts'
import type { Exclusions, SearchInput, SearchItem, SearchResponse, SearchScope } from './types.ts'

interface Candidate {
  row: SearchRow
  snapshot: SearchRow
  name: string
  evidence: string
  score: number
}

export async function searchFiles(
  db: Database, ops: FileOps, input: SearchInput,
  analyzeSearch: (query: string) => Promise<SearchIntent | undefined>,
  readExclusions: () => Exclusions = emptyExclusions,
): Promise<SearchResponse> {
  const started = Date.now()
  const query = String(input.query ?? '').trim()
  if (!query) throw new DomainError('E_INVALID_ARGUMENT', '搜索词不能为空')
  if (input.history !== undefined && (!Array.isArray(input.history) || input.history.length > 6 ||
      input.history.some(turn => typeof turn !== 'string' || !turn.trim() || turn.length > 200))) {
    throw new DomainError('E_INVALID_ARGUMENT', '最多提供六条历史提问，每条限 1 至 200 字')
  }
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
  const rows = searchRows(db, input.scope)
  const hasRows = rows.any()
  const scope = input.scope?.type === 'index' ? 'index' : 'records'
  let note = scope === 'records' ? '范围：已整理记录'
    : !hasRows ? '该范围尚未建立索引，不可检索（请先建立索引）'
      : input.scope.roots?.length ? '范围：所选索引目录' : '范围：全部索引目录'
  let intent: SearchIntent | undefined
  if (hasRows && input.strategy === 'localModel') {
    try {
      intent = await analyzeSearch(query)
    } catch {
      // E06：模型故障时按本地规则与关键词查找。
    }
    if (intent) {
      note += ' · 智能查找'
      if (input.history?.length) note += ' · 已结合上一条提问'
    } else {
      const local = isNaturalSearchQuery(query, input.history ?? [])
        ? localSearchIntent(query, input.history ?? [])
        : undefined
      if (local) {
        intent = local
        note += ' · 本地模型不可用，已切回关键词与本地规则查找'
        if (input.history?.length) note += ' · 已结合上一条提问'
      } else {
        note += ' · 本地模型不可用或未能解析查询，已切回关键词查找'
      }
    }
  }

  const locate = searchLocations(db)
  const exclusions = readExclusions()
  const tokens = tokenizeQuery(query)
  const candidates: Candidate[] = []
  const order = (left: Candidate, right: Candidate) => right.score - left.score
  for (const snapshot of rows.rows()) {
    const path = locate(snapshot)
    if (!availableLocation(snapshot, path, exclusions)) continue
    const row = path === snapshot.path ? snapshot : { ...snapshot, path, name: null, rel_path: basename(snapshot.path) }
    const name = row.name ?? basename(row.path)
    const result = intent
      ? scoreIntent(row, name, intent)
      : scoreKeyword(row, name, query.toLowerCase(), tokens)
    if (result.score > 0) candidates.push({ row, snapshot, name, ...result })
    if (candidates.length >= limit + 512) {
      candidates.sort(order)
      candidates.length = limit
    }
  }

  const items: SearchItem[] = []
  for (const { row, snapshot, name, evidence } of candidates.sort(order).slice(0, limit)) {
    const stale = await isStale(ops, row, row.path)
    // Rules can change while filesystem checks are in progress.
    if (!availableLocation(snapshot, row.path, readExclusions())) continue
    items.push({
      fileId: row.id, name, path: row.path, snippet: stale ? '' : evidence, type: row.file_type, size: row.size,
      modifiedAt: new Date(row.mtime_ms).toISOString(), stale,
      actions: stale ? [] : canOpenDocument(row.path) ? ['open', 'revealInFolder'] : ['revealInFolder'],
    })
  }
  return { items, tookMs: Date.now() - started, staleCount: items.filter((item) => item.stale).length, note }
}

async function isStale(ops: FileOps, row: SearchRow, path: string): Promise<boolean> {
  const current = await ops.statFile(path)
  return !current || current.size !== row.size || Math.round(current.mtimeMs) !== row.mtime_ms
}

export async function resolveSearchResultPath(
  db: Database, ops: FileOps, fileId: string, scope: SearchScope, policy: ProtectedPolicy, exclusions: Exclusions,
  requireOpenable: boolean,
): Promise<string> {
  if (typeof fileId !== 'string' || !fileId || (scope?.type !== 'records' && scope?.type !== 'index')) {
    throw new DomainError('E_INVALID_ARGUMENT', '缺少检索结果标识或范围')
  }
  const row = searchRows(db, scope, fileId).first()
  if (!row) throw new DomainError('E_TASK_NOT_FOUND', '检索结果已不存在，请重新查找')
  const path = searchLocations(db)(row)
  if (!availableLocation(row, path, exclusions)) {
    throw new DomainError('E_PATH_EXCLUDED', '检索结果已移出索引范围或被排除')
  }
  const canonical = await resolveOpenDocument(path, authorizedRoots(row), exclusions, policy, requireOpenable)
  if (await isStale(ops, row, canonical)) {
    throw new DomainError('E_SOURCE_CHANGED', '文件已变化，请重新扫描或重建索引')
  }
  return canonical
}

interface SearchField {
  text: string
  kind: 'name' | 'basename' | 'keywords' | 'snippet' | 'path' | 'rel' | 'reason'
  weight: number
  lower: string
}

function searchFields(row: SearchRow, name: string): SearchField[] {
  const fields: Array<Omit<SearchField, 'lower'>> = [
    { text: name, kind: 'name', weight: 8 },
    { text: basename(row.rel_path || ''), kind: 'basename', weight: 8 },
    { text: row.root ? '' : row.tokens ?? '', kind: 'keywords', weight: 6 },
    { text: row.snippet ?? '', kind: 'snippet', weight: 5 },
    { text: row.path, kind: 'path', weight: 2 },
    { text: row.rel_path ?? (row.root ? relative(row.root, row.path) : ''), kind: 'rel', weight: 3 },
    { text: row.reason ?? '', kind: 'reason', weight: 1 },
  ]
  return fields.map((field) => ({ ...field, lower: field.text.toLowerCase() }))
}

function excerptAround(text: string, term: string): string {
  if (!text || text.length <= 120) return text
  const index = text.toLowerCase().indexOf(term.toLowerCase())
  if (index < 0) return text.slice(0, 120)
  const start = Math.max(0, index - 40)
  const end = Math.min(text.length, index + term.length + 80)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

function fieldEvidence(field: SearchField, row: SearchRow, name: string, term: string): string {
  if (field.kind === 'name' || field.kind === 'basename') return field.text
  if (field.kind === 'snippet') return excerptAround(row.snippet ?? field.text, term) || name
  if (field.kind === 'keywords') return excerptAround(row.snippet || name, term) || name
  if (field.kind === 'reason') return row.snippet || row.reason || name
  return excerptAround(field.text, term) || name
}

function scoreIntent(row: SearchRow, name: string, intent: SearchIntent): { score: number; evidence: string } {
  if ((intent.fileType && row.file_type !== intent.fileType) ||
      (intent.extension && extname(name).toLowerCase() !== '.' + intent.extension) ||
      (intent.modified && (row.mtime_ms < intent.modified.from || row.mtime_ms >= intent.modified.until))) {
    return { score: 0, evidence: '' }
  }
  if (!intent.keywords.length) {
    return { score: intent.listAll || intent.fileType || intent.extension || intent.modified ? 1 : 0,
      evidence: row.snippet || name }
  }
  // 只匹配用户范围内已保存的数据。主主题命中优先，名称、正文的权重高于目录和旧分类理由。
  const fields = searchFields(row, name)
  let score = 0
  let strongest = 0
  let evidence = ''
  const countTerms = (words: string[], weight: number) => {
    for (const word of words) {
      const field = fields.find(({ lower }) => lower.includes(word))
      if (!field) continue
      const points = weight + field.weight
      score += points
      if (points > strongest) {
        strongest = points
        evidence = fieldEvidence(field, row, name, word)
      }
    }
  }
  countTerms(intent.keywords, 100)
  countTerms(intent.relatedTerms, 0)
  return { score, evidence }
}

/** 中文保留双字词兜底，英文按空白和标点切词。 */
function tokenizeQuery(text: string): string[] {
  const lowered = text.toLowerCase()
  const tokens = new Set<string>()
  for (const part of lowered.split(/[\s,，。;；:：/\\|()（）[\]【】"'“”]+/)) {
    if (!part) continue
    if (/[\u4e00-\u9fff]/.test(part)) {
      if (part.length <= 2) tokens.add(part)
      for (let index = 0; index + 2 <= part.length; index += 1) tokens.add(part.slice(index, index + 2))
    } else if (part.length >= 2) {
      tokens.add(part)
    }
  }
  if (tokens.size === 0) tokens.add(lowered)
  return [...tokens].slice(0, 20)
}

function scoreKeyword(row: SearchRow, name: string, query: string, tokens: string[]): { score: number; evidence: string } {
  // 索引的 tokens 是名称和正文拼接，不能当作独立关键词。
  const fields = searchFields(row, name).map((field) => ({
    ...field, weight: field.kind === 'name' || field.kind === 'basename' ? 10 : field.kind === 'snippet' ? 5 : field.kind === 'keywords' ? 4 : field.weight,
  }))
  const phrase = query.trim()
  if (phrase) {
    const field = fields.find(({ lower }) => lower.includes(phrase))
    if (field) {
      const score = field.weight * 20 + tokens.reduce((total, token) =>
        total + (fields.find(({ lower }) => lower.includes(token))?.weight ?? 0), 0)
      return { score, evidence: fieldEvidence(field, row, name, phrase) }
    }
  }
  let hits = 0
  let score = 0
  let evidence = ''
  for (const token of tokens) {
    const field = fields.find(({ lower }) => lower.includes(token))
    if (!field) continue
    hits += 1
    score += field.weight
    if (!evidence) evidence = fieldEvidence(field, row, name, token)
  }
  if (hits === 0 || (tokens.length > 1 && hits < tokens.length)) {
    return { score: 0, evidence: '' }
  }
  return { score, evidence: evidence || row.snippet || row.reason || name }
}
