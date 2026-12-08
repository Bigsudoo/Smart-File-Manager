export interface EvidenceInput {
  source: 'rule' | 'model' | 'user' | 'mapped' | 'history' | 'batch' | 'fallback' | 'broad' | 'unplaced'
  matchedKeywords: readonly string[]
  snippet: string
  leaf: string
  topic: string | null
}

const fallback = '未能确定可用大类，暂放兜底目录'

export function composeEvidence(input: EvidenceInput): { text: string; parts: string[] } {
  const singleLine = (value: string) => value.replace(/\s+/gu, ' ').trim()
  const leaf = singleLine(input.leaf)
  const topic = singleLine(input.topic ?? '')
  let parts: string[]
  let separator = '；'
  switch (input.source) {
    case 'rule': {
      const keywords = input.matchedKeywords.map(singleLine).filter(Boolean).join('、')
      parts = [`按用途归入「${leaf}」`]
      if (keywords) parts.unshift(`文件名或正文命中「${keywords}」`)
      separator = '，'
      break
    }
    case 'model': {
      const snippet = Array.from(singleLine(input.snippet)).slice(0, 60).join('').trimEnd()
      parts = [`模型建议：${leaf}`, `依据片段「${snippet || '无正文'}」`]
      break
    }
    case 'mapped':
      parts = [topic ? `用途「${leaf}」按固定映射归入「${topic}」` : fallback]
      break
    case 'user':
      parts = [topic ? `沿用你此前指定的分类「${topic}」` : fallback]
      break
    case 'history':
      parts = [topic ? `沿用本目录历史大类「${topic}」` : fallback]
      break
    case 'batch':
      parts = [topic ? `沿用本批次同用途的大类「${topic}」` : fallback]
      break
    case 'fallback':
      parts = [fallback]
      break
    case 'broad':
      parts = [`用途名「${leaf}」过于宽泛，需复核`]
      break
    case 'unplaced':
      parts = ['两级目录未通过路径校验，待用户指定目标']
      break
  }
  return { text: parts.join(separator), parts }
}
