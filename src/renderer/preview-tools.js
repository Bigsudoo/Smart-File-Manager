// FR-13/14：匹配本次任务已有的内容证据和前后路径，不读取文件。
const wordBreaker = new Intl.Segmenter('zh-CN', { granularity: 'word' })

function searchTerms(query) {
  return query.normalize('NFKC').toLowerCase().trim().split(/[\s,，、;；]+/).filter(Boolean).map((text) => {
    const parts = [...wordBreaker.segment(text)].filter((part) => part.isWordLike).map((part) => part.segment)
    return { text, parts: parts.length > 1 && parts.every((part) => part.length > 1) ? parts : [] }
  })
}

// 完整词优先；分词补召回放在完整命中之后。每个词都必须匹配。
function matchRank(terms, proposal, item) {
  if (!terms.length) return 0
  const paths = [proposal?.fromPath, proposal?.targetPath, item?.fromPath, item?.toPath].filter(Boolean)
  const fields = [
    [proposal?.fileName, ...paths.map(path => path.split(/[\\/]/).pop())],
    proposal?.keywords || [],
    [proposal?.snippet],
    [...paths, proposal?.topic, proposal?.reason, item?.errorCode, item?.message],
  ].map(group => group.join(' ').normalize('NFKC').toLowerCase())
  const text = fields.join(' ')
  let score = 0
  for (const term of terms) {
    const rank = fields.findIndex(field => field.includes(term.text))
    if (rank >= 0) score += rank
    else if (term.parts.length && term.parts.every(part => text.includes(part))) score += 4 * terms.length
    else return Infinity
  }
  return score
}

function matchFile(terms, proposal, item) {
  return Number.isFinite(matchRank(terms, proposal, item))
}

function rankedFiles(items, terms, results = false) {
  if (!terms.length) return items
  return items.map(file => ({file, score: results ? matchRank(terms, file.evidence, file) : matchRank(terms,file)}))
    .filter(row => Number.isFinite(row.score)).sort((a,b) => a.score - b.score).map(row => row.file)
}

// FR-07：按文件生成可编辑候选名。关键词必须能从原文中核对，保留手动名称和已核对的避让结果。
function suggestedStem(item, automaticTarget) {
  if (!item.snippet || item.attempted || !['pending', 'conflict'].includes(item.status)) return ''
  const name = item.fromPath.split(/[\\/]/).pop()
  if (automaticTarget !== item.targetPath && name !== item.targetPath.split(/[\\/]/).pop()) return ''
  const stem = name.replace(/\.[^.]*$/, '').normalize('NFKC')
  // 长随机字母串和字母数字混排编号。保留常见英文词和有意义的短名称。
  const opaque = /^[a-z\d]{8,}$/i.test(stem) &&
    (/[bcdfghjklmnpqrstvwxyz]{5}/i.test(stem) || /(?:[a-z]\d+){2}|\d[a-z]+\d/i.test(stem))
  if (!opaque && !/^(?:(?:新建|未命名|无标题|未知|默认|扫描件?|文件|文本|文档|资料|副本|第|份|批|报告|图片|下载|复印件|copy|untitled|document|doc|scan|img|file|temp|test|word|pdf|[一二三四五六七八九十百\d\s_.()\-])+|[a-f0-9]{8,}|[a-z]{1,4}\d{3,})$/i.test(stem)) return ''
  const snippet = item.snippet.normalize('NFKC')
  const words = [...new Set((item.keywords ?? []).map((word) => word.normalize('NFKC').trim())
    .filter((word) => /^[\p{L}\p{N}]{2,20}$/u.test(word) && /\p{L}/u.test(word) &&
      snippet.includes(word) && !/^(文件|资料|文档|未归类|内容|未知|附件|正文)$/.test(word)))]
  const title = snippet.match(/^(?:\s*[#《【]?\s*)([\p{L}\p{N}]{2,28}(?:会议纪要|申请表|申请|通知|报告|方案|计划|总结|合同|协议|清单|说明书|课程表|教案|讲义|论文|手册|记录|证明))/u)?.[1]
  const heading = snippet.trim().match(/^([\p{L}\p{N}]{4,24})(?=\s|[，。；：、]|$)/u)?.[1]
  const keywords = words.slice(0, 3).join('-')
  const candidate = title || (keywords.length >= 3 && keywords) || (opaque && heading) || ''
  if (candidate.length < 3 || candidate === stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(candidate)) return ''
  return candidate
}

// 原名和正文建议名仅用于提示，真正的目标冲突由主进程判定（FR-08）。
function relatedNames(items, drafts) {
  const stems = new Map(drafts.map(({ item, stem }) => [item.id, stem]))
  const groups = new Map()
  for (const item of items) {
    if (item.attempted || item.status === 'excluded') continue
    const name = item.fromPath.split(/[\\/]/).pop()
    const stem = stems.get(item.id)
    const proposed = stem && stem + (name.match(/\.[^.]+$/)?.[0] ?? '')
    for (const label of [name, proposed, item.targetPath.split(/[\\/]/).pop()]) {
      if (!label) continue
      const key = label.toLowerCase()
      if (!groups.has(key)) groups.set(key, { label, items: new Map() })
      groups.get(key).items.set(item.id, item)
    }
  }
  const unique = new Map()
  for (const { label, items } of groups.values()) {
    if (items.size < 2) continue
    const key = JSON.stringify([...items.keys()])
    if (!unique.has(key)) unique.set(key, { labels: [], members: [...items.values()] })
    unique.get(key).labels.push(label)
  }
  return [...unique.values()]
}
