/** FR-13、FR-14：检索现有本地快照，模型意图仅作为确定性检索的输入。 */
import { basename, extname, relative, resolve } from 'node:path'
import type { Database } from './db.ts'
import { DomainError } from './errors.ts'
import type { FileOps } from './file-ops.ts'
import type { SearchIntent } from './search-intent.ts'
import type { SearchInput, SearchItem, SearchResponse } from './types.ts'

interface SearchRow {
  id: string
  path: string
  root: string | null
  rel_path: string | null
  name: string | null
  file_type: string
  size: number
  mtime_ms: number
  snippet: string | null
  tokens: string | null
  reason: string | null
}

export async function searchFiles(
  db: Database, ops: FileOps, input: SearchInput,
  analyzeSearch: (query: string) => Promise<SearchIntent | undefined>,
): Promise<SearchResponse> {
  const started = Date.now()
  const query = String(input.query ?? '').trim()
  if (!query) throw new DomainError('E_INVALID_ARGUMENT', '搜索词不能为空')
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
  const scope = input.scope?.type === 'index' ? 'index' : 'records'
  let note = '范围：已整理记录'
  let rows: SearchRow[]
  if (scope === 'index') {
    const roots = (input.scope.roots ?? []).map((root) => resolve(root))
    const where = roots.length ? `WHERE root IN (${roots.map(() => '?').join(',')})` : ''
    rows = db.prepare(
      `SELECT id, path, root, NULL AS rel_path, name, file_type, size, mtime_ms, snippet, tokens, NULL AS reason
       FROM index_docs ${where} LIMIT 50000`,
    ).all(...roots) as unknown as SearchRow[]
    note = rows.length
      ? `范围：索引（${roots.length || '全部'} 个目录）`
      : '该范围尚未建立索引，不可检索（请先建立索引）'
  } else {
    rows = db.prepare(
      // 撤销同样追加成功的反向移动。失败的执行或重试不能改变定位路径。
      `WITH latest AS (
         SELECT proposal_id, MAX(rowid) AS seq FROM execution_items
         WHERE result = 'success' GROUP BY proposal_id
       )
       SELECT f.id, COALESCE(e.to_path, f.abs_path) AS path, NULL AS root, f.rel_path, NULL AS name,
              f.file_type, f.size, f.mtime_ms, p.snippet,
              COALESCE(p.keywords, '') || ' ' || COALESCE(p.topic, '') AS tokens, p.reason
       FROM files f LEFT JOIN proposals p ON p.file_id = f.id
       LEFT JOIN latest l ON l.proposal_id = p.id
       LEFT JOIN execution_items e ON e.rowid = l.seq`,
    ).all() as unknown as SearchRow[]
  }

  let intent: SearchIntent | undefined
  if (rows.length && input.strategy === 'localModel') {
    try {
      intent = await analyzeSearch(query)
    } catch {
      // E06：模型不可达、超时或返回非法意图时沿用关键词查询。
    }
    note += intent ? ' · 智能查找' : ' · 本地模型不可用或未能解析查询，已切回关键词查找'
  }

  const tokens = tokenizeQuery(query)
  const candidates: Array<{ row: SearchRow; name: string; evidence: string; score: number }> = []
  for (const row of rows) {
    const name = row.name ?? basename(row.path)
    const result = intent ? scoreIntent(row, name, intent) : {
      score: scoreText(row, name, query.toLowerCase(), tokens),
      evidence: row.snippet || row.reason || '',
    }
    if (result.score > 0) candidates.push({ row, name, ...result })
  }
  candidates.sort((a, b) => b.score - a.score)

  const items: SearchItem[] = []
  for (const { row, name, evidence } of candidates.slice(0, limit)) {
    items.push({
      fileId: row.id, name, path: row.path, snippet: evidence, type: row.file_type, size: row.size,
      modifiedAt: new Date(row.mtime_ms).toISOString(),
      stale: (await ops.statFile(row.path)) === null,
      actions: ['viewTaskHistory'],
    })
  }
  return { items, tookMs: Date.now() - started, staleCount: items.filter((item) => item.stale).length, note }
}

function scoreIntent(row: SearchRow, name: string, intent: SearchIntent): { score: number; evidence: string } {
  if ((intent.fileType && row.file_type !== intent.fileType) ||
      (intent.extension && extname(name).toLowerCase() !== '.' + intent.extension) ||
      (intent.modified && (row.mtime_ms < intent.modified.from || row.mtime_ms >= intent.modified.until))) {
    return { score: 0, evidence: '' }
  }
  // 只匹配用户范围内已保存的数据。主主题命中优先，名称、正文的权重高于目录和旧分类理由。
  const fields = [
    { text: name, weight: 8 },
    { text: basename(row.rel_path || ''), weight: 8 },
    { text: row.root ? '' : row.tokens ?? '', weight: 6 },
    { text: row.snippet ?? '', weight: 5 },
    { text: row.path, weight: 2 },
    { text: row.rel_path ?? (row.root ? relative(row.root, row.path) : ''), weight: 3 },
    { text: row.reason ?? '', weight: 1 },
  ].map((field) => ({ ...field, lower: field.text.toLowerCase() }))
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
        evidence = field.text
      }
    }
  }
  countTerms(intent.keywords, 100)
  countTerms(intent.relatedTerms, 0)
  if (!intent.keywords.length) return { score: 1, evidence: row.snippet || name }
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

function scoreText(row: SearchRow, name: string, query: string, tokens: string[]): number {
  // 索引的 tokens 是名称和正文拼接，不能当作独立关键词。
  const fields = [name, basename(row.rel_path || ''), row.root ? '' : row.tokens,
    row.snippet, row.path, row.rel_path, row.reason].map(value => value?.toLowerCase() ?? '')
  const weights = [4, 4, 3, 2, 1, 1, 1]
  const weight = (term: string) => weights[fields.findIndex(field => field.includes(term))] ?? 0
  return weight(query) * (4 * tokens.length + 1) + tokens.reduce((score, token) => score + weight(token), 0)
}
