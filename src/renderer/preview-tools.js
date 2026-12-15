// FR-13/14：匹配本次任务已有的内容证据和前后路径，不读取文件。
const wordBreaker = new Intl.Segmenter('zh-CN', { granularity: 'word' })

function searchTerms(query) {
  return query.normalize('NFKC').toLowerCase().trim().split(/[\s,，、;；]+/).filter(Boolean).map((text) => {
    const parts = [...wordBreaker.segment(text)].filter((part) => part.isWordLike).map((part) => part.segment)
    return { text, parts: parts.length > 1 && parts.every((part) => part.length > 1) ? parts : [] }
  })
}

function matchFile(terms, proposal, item) {
  if (!terms.length) return true
  const fields = [proposal?.fileName, proposal?.fromPath, proposal?.targetPath, proposal?.topic,
    proposal?.keywords?.join(' '), proposal?.snippet, proposal?.reason,
    item?.fromPath, item?.toPath, item?.errorCode, item?.message]
  const text = fields.join(' ').normalize('NFKC').toLowerCase()
  return terms.every((term) => text.includes(term.text) ||
    (term.parts.length > 0 && term.parts.every((part) => text.includes(part))))
}

// FR-07：按文件生成可编辑候选名。关键词必须能从原文中核对，保留手动名称和避让重名的结果。
function suggestedStem(item) {
  if (!item.snippet || item.attempted || item.status !== 'pending') return ''
  const name = item.fromPath.split(/[\\/]/).pop()
  if (name !== item.targetPath.split(/[\\/]/).pop()) return ''
  const stem = name.replace(/\.[^.]*$/, '').normalize('NFKC')
  if (!/^(?:(?:新建|未命名|无标题|未知|默认|扫描件?|文件|文本|文档|资料|副本|第|份|批|报告|图片|下载|复印件|copy|untitled|document|doc|scan|img|file|temp|test|word|pdf|[一二三四五六七八九十百\d\s_.()\-])+|[a-f0-9]{8,}|[a-z]{1,4}\d{3,})$/i.test(stem)) return ''
  const snippet = item.snippet.normalize('NFKC')
  const words = [...new Set((item.keywords ?? []).map((word) => word.normalize('NFKC').trim())
    .filter((word) => /^[\p{L}\p{N}]{2,20}$/u.test(word) && /\p{L}/u.test(word) &&
      snippet.includes(word) && !/^(文件|资料|文档|未归类|内容|未知|附件|正文)$/.test(word)))]
  const title = snippet.match(/^(?:\s*[#《【]?\s*)([\p{L}\p{N}]{2,28}(?:会议纪要|申请表|通知|报告|方案|计划|总结|合同|协议|清单|说明书|课程表|教案|讲义|论文|手册|记录|证明))/u)?.[1]
  const candidate = title || words.slice(0, 3).join('-')
  if (candidate.length < 3 || candidate === stem || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(candidate)) return ''
  return candidate
}
