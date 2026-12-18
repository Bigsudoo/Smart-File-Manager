/**
 * FR-13：模型不可用时的本地查询理解。
 *
 * 只解析用户提问文本，不读取文件、不猜测路径；输出与模型意图相同的结构。
 * 支持把上一条提问的主主题沿用到“只看 PDF / 只看今年的”等追问，并提取
 * 文件类型、扩展名与修改时间条件。无法得出有效意图时返回 undefined，由调用方回退关键词检索。
 */
import type { SearchIntent } from './search-intent.ts'

const EXTENSIONS = ['pdf', 'docx?', 'xlsx?', 'pptx?', 'txt', 'md', 'csv', 'zip', 'rar', '7z',
  'jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'mp4', 'mov', 'avi', 'mkv'] as const
const EXTENSION_PATTERN = new RegExp(
  `(?:\\.)?(?<![a-z0-9])(${EXTENSIONS.join('|')})(?![a-z0-9])`, 'iu',
)
const FOLLOW_UP = /^(?:只看|只要|仅看|仅要|再|还|加|以及|其中|另外|换|改|这|那|它们?|里面|上面|前面|刚才|上一个|上一条)/u
const LIST_PATTERN = /(?:有|是)?(?:什么|哪些|啥)(?:文件|文档|资料|内容)?|(?:列出|列一下|看看|查看|显示)(?:一下)?(?:所有|全部|这里(?:面)?的?)?(?:文件|文档|资料)|^(?:全部|所有)(?:文件|文档|资料)$/u
const GENERIC_WORDS = /(?:帮我|帮忙|请问|请|给我|我想要|想要|我想|想找|需要|查找|搜索|找一下|找一份|找找|找出|找到|找|一份|一个|一些|有一份|有一个|关于|有关|相关的|相关|这里面|这里|这儿|这个|那个|这些|那些|的文档|的文件|的资料|的内容|文档|文件|资料|内容|看看|看一下|列一下|列出|显示|所有|全部|有哪些|有什么|啥|呢|吗|吧|啊|以及|还有|另外|加上|换成|改为|只要|只看|仅看|仅要|修改过的|更新过的|修改的|更新的)/gu
const STRONG_TYPES: Array<[RegExp, string]> = [
  [/图片|照片|图像|相片|截图/u, 'image'],
  [/视频|影片|录像/u, 'video'],
  [/压缩包|压缩文件/u, 'archive'],
]
const DATE_WORDS = /(?:修改|更新|改过|最近|今年|去年|前年|本月|这个月|上个月|上月|本周|这周|上周)/u

type LocalIntent = SearchIntent & { listAll?: boolean }

interface PartialTurn {
  keywords: string[]
  fileType: string | null
  extension: string | null
  modified: SearchIntent['modified']
  listAll: boolean
}

function cleanText(query: string): string {
  return String(query ?? '').normalize('NFKC').trim().toLowerCase()
}

/** 提取并移除日期条件；只有带修改/更新或筛选语气的日期才当作时间筛选。 */
function extractModified(text: string, now: Date): { rest: string; modified: SearchIntent['modified'] } {
  if (!DATE_WORDS.test(text) && !/(?:只看|只要|仅看|仅要)/u.test(text)) return { rest: text, modified: null }
  const explicitCue = /(?:修改|更新)/u.test(text)
  const datePatterns: Array<{ re: RegExp; range: (match: RegExpExecArray) => SearchIntent['modified'] }> = [
    {
      re: /(\d{4})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/u,
      range: (m) => {
        const year = Number(m[1]), month = Number(m[2]), day = m[3] ? Number(m[3]) : 1
        if (month < 1 || month > 12 || day < 1 || day > 31) return null
        const from = new Date(year, month - 1, day)
        if (from.getFullYear() !== year || from.getMonth() !== month - 1 || from.getDate() !== day) return null
        const until = m[3] ? new Date(year, month - 1, day + 1) : new Date(year, month, 1)
        return { from: from.getTime(), until: until.getTime() }
      },
    },
    {
      re: /(\d{4})\s*年/u,
      range: (m) => {
        const year = Number(m[1])
        return { from: new Date(year, 0, 1).getTime(), until: new Date(year + 1, 0, 1).getTime() }
      },
    },
    {
      re: /(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/u,
      range: (m) => {
        const year = now.getFullYear(), month = Number(m[1]), day = m[2] ? Number(m[2]) : 1
        if (month < 1 || month > 12 || day < 1 || day > 31) return null
        const from = new Date(year, month - 1, day)
        if (from.getFullYear() !== year || from.getMonth() !== month - 1 || from.getDate() !== day) return null
        const until = m[2] ? new Date(year, month - 1, day + 1) : new Date(year, month, 1)
        return { from: from.getTime(), until: until.getTime() }
      },
    },
    {
      re: /(今年|去年|前年)/u,
      range: (m) => {
        const offset = m[1] === '今年' ? 0 : m[1] === '去年' ? -1 : -2
        const year = now.getFullYear() + offset
        return { from: new Date(year, 0, 1).getTime(), until: new Date(year + 1, 0, 1).getTime() }
      },
    },
    {
      re: /(?:本月|这个月)/u,
      range: () => ({ from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), until: new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime() }),
    },
    {
      re: /(?:上个月|上月)/u,
      range: () => ({ from: new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(), until: new Date(now.getFullYear(), now.getMonth(), 1).getTime() }),
    },
    {
      re: /最近\s*(\d+)\s*(天|日|周|个月|月)/u,
      range: (m) => {
        const count = Number(m[1])
        const unit = m[2]
        const days = unit === '周' ? count * 7 : unit === '个月' || unit === '月' ? count * 30 : count
        if (!Number.isFinite(days) || days <= 0) return null
        const until = now.getTime() + 60_000
        return { from: until - days * 24 * 3600_000, until }
      },
    },
  ]
  for (const { re, range } of datePatterns) {
    const match = re.exec(text)
    if (!match) continue
    if (!explicitCue && !/(?:只看|只要|仅看|仅要)/u.test(text) && !/^(?:最近|今年|去年|前年|本月|这个月|上个月|上月)/u.test(match[0])) continue
    const modified = range(match)
    if (!modified) continue
    return { rest: text.slice(0, match.index) + ' ' + text.slice(match.index + match[0].length), modified }
  }
  return { rest: text, modified: null }
}

function parseTurn(query: string, now: Date): PartialTurn {
  let rest = cleanText(query)
  const listAll = LIST_PATTERN.test(rest)
  let extension: string | null = null
  const extMatch = EXTENSION_PATTERN.exec(rest)
  if (extMatch) {
    extension = extMatch[1]!.toLowerCase()
    rest = rest.slice(0, extMatch.index) + ' ' + rest.slice(extMatch.index + extMatch[0].length)
  }
  let fileType: string | null = null
  for (const [pattern, type] of STRONG_TYPES) {
    if (pattern.test(rest)) {
      fileType = type
      rest = rest.replace(new RegExp(pattern.source, pattern.flags + 'g'), ' ')
    }
  }
  if (!fileType && /(?:只看|只要|仅看|仅要|都是|全部是)\s*文档/u.test(rest)) {
    fileType = 'document'
    rest = rest.replace(/文档/gu, ' ')
  }
  const dated = extractModified(rest, now)
  rest = dated.rest
  rest = rest.replace(GENERIC_WORDS, ' ')
  const keywords = [...new Set(rest
    .split(/[\s,，。;；、/\\|()（）[\]【】"'“”]+/u)
    .map((token) => token.replace(/^[和与及跟的]+|[和与及跟的]+$/gu, '').trim())
    .filter((token) => token.length >= 2 && /[\p{L}\p{N}]/u.test(token)))]
    .slice(0, 5)
  return { keywords, fileType, extension, modified: dated.modified, listAll }
}

/** 是否值得走本地规则理解（自然语言、筛选条件或追问）；普通关键词保持原检索口径。 */
export function isNaturalSearchQuery(query: string, history: readonly string[] = []): boolean {
  if (history.length > 0) return true
  const text = cleanText(query)
  return /(?:帮我|帮忙|请|找|查|搜索|关于|有关|文件|文档|资料|一份|一个|什么|哪些|怎么|这|那|里面|只看|只要|仅看|仅要|修改|更新|今年|去年|前年|本月|这个月|上个月|上月|最近|pdf|docx?|xlsx?|pptx?|txt|jpe?g|png|gif|mp4|zip|rar)/u.test(text)
}

export function localSearchIntent(query: string, history: readonly string[] = [], now = new Date()): LocalIntent | undefined {
  const state: LocalIntent = { keywords: [], relatedTerms: [], fileType: null, extension: null, modified: null, listAll: false }
  let touched = false
  let hadTopic = false
  for (const turn of [...history, query]) {
    const text = cleanText(turn)
    if (!text) continue
    const parsed = parseTurn(text, now)
    const followUp = FOLLOW_UP.test(text)
    const hasTopic = parsed.keywords.length > 0
    if (hasTopic) {
      if (followUp && hadTopic && /^(?:加上|还有|另外|以及|再找|还要)/u.test(text)) {
        state.keywords = [...new Set([...state.keywords, ...parsed.keywords])].slice(0, 5)
      } else {
        state.keywords = parsed.keywords
      }
      state.listAll = parsed.listAll && parsed.keywords.length === 0 ? state.listAll : false
      hadTopic = true
      state.fileType = parsed.fileType
      state.extension = parsed.extension
      state.modified = parsed.modified
    } else {
      // 没有新主题的提问视为对上一条的筛选追问：保留主题，只更新出现的筛选条件。
      if (parsed.listAll) state.listAll = true
      if (parsed.fileType !== null) state.fileType = parsed.fileType
      if (parsed.extension !== null) state.extension = parsed.extension
      if (parsed.modified !== null) state.modified = parsed.modified
    }
    if (hasTopic || parsed.fileType !== null || parsed.extension !== null || parsed.modified !== null || parsed.listAll) touched = true
  }
  if (!touched) return undefined
  if (!state.keywords.length && state.fileType === null && state.extension === null && state.modified === null && !state.listAll) {
    return undefined
  }
  return state
}
