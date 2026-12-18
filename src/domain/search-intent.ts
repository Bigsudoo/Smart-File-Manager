/** FR-13、BR-07：模型仅解析查询，字段与筛选值由本地校验。 */
export const SEARCH_INTENT_SCHEMA = {
  type: 'object',
  required: ['keywords', 'relatedTerms', 'fileType', 'extension', 'modified'],
  additionalProperties: false,
  properties: {
    keywords: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 48 } },
    relatedTerms: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 48 } },
    fileType: { enum: [null, 'document', 'archive', 'image', 'video', 'other'] },
    extension: { type: ['string', 'null'] },
    modified: { type: ['string', 'null'] },
  },
}

export interface SearchIntent {
  keywords: string[]
  relatedTerms: string[]
  fileType: string | null
  extension: string | null
  modified: { from: number; until: number } | null
  /** 本地规则理解到“列出该范围内的文件”类请求时使用；模型意图不返回此字段。 */
  listAll?: boolean
}

const GENERIC = new Set(['一份', '一个', '有一份', '关于', '有关', '的文档', '文档', '文件', '资料', '相关', '查找', '搜索', '帮我'])

function parseTerms(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 5 ||
      !value.every((term) => typeof term === 'string' && term.length <= 48 && !/\p{C}/u.test(term))) return null
  return [...new Set((value as string[]).map((term) => term.toLowerCase().trim()).filter(
    (term) => /[\p{L}\p{N}]/u.test(term) && !GENERIC.has(term),
  ))]
}

function modifiedRange(raw: string): SearchIntent['modified'] {
  const date = /^(\d{4})(?:[-年](\d{1,2})(?:[-月](\d{1,2})日?|月)?)?年?$/u.exec(raw)
  if (!date) return null
  const year = Number(date[1])
  const month = Number(date[2] ?? 1)
  const day = Number(date[3] ?? 1)
  const start = new Date(year, month - 1, day)
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return null
  const end = date[3] ? new Date(year, month - 1, day + 1)
    : date[2] ? new Date(year, month, 1) : new Date(year + 1, 0, 1)
  return { from: start.getTime(), until: end.getTime() }
}

export function parseSearchIntent(content: string, query: string): SearchIntent | null {
  let data: unknown
  try {
    data = JSON.parse(content)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 5) return null
  const { keywords, relatedTerms, fileType, extension, modified } = data as Record<string, unknown>
  const primary = parseTerms(keywords)
  const related = parseTerms(relatedTerms)
  if (!primary || !related || !SEARCH_INTENT_SCHEMA.properties.fileType.enum.includes(fileType as string | null)) return null

  let ext: string | null = null
  if (extension !== null) {
    if (typeof extension !== 'string' || !/^[a-z0-9]{1,10}$/iu.test(extension) ||
        !new RegExp(`(?<![a-z0-9])${extension}(?![a-z0-9])`, 'iu').test(query)) return null
    ext = extension.toLowerCase()
  }
  let range: SearchIntent['modified'] = null
  if (modified !== null) {
    if (typeof modified !== 'string' || !query.includes(modified) || !/修改|更新/u.test(query)) return null
    range = modifiedRange(modified)
    if (!range) return null
  }
  if (!primary.length && !range && !ext && fileType === null) return null
  return {
    keywords: primary,
    relatedTerms: related.filter((term) => !primary.includes(term)),
    fileType: fileType as string | null,
    extension: ext,
    modified: range,
  }
}
