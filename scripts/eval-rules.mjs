import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { resolveLocalTopic } from '../src/domain/category-placement.ts'
import { canonicalLeaf, needsCategoryReview } from '../src/domain/category-topics.ts'
import { analyzeRuleMatches, CLASSIFICATION_SUBDIRS, UNCLASSIFIED_GROUP } from '../src/domain/classify.ts'
import { extractSnippet } from '../src/domain/content.ts'
import { classifyFileType } from '../src/domain/policy.ts'

const categoryToLeaf = new Map([
  ['会议纪要', '会议纪要'], ['合同协议', '合同'], ['实验报告', '实验报告'], ['课件讲义', '课件'],
  ['课程作业', '作业'], ['技术文档', '技术文档'], ['通知公告', '通知公告'], ['票据报销', '票据'],
])
const labels = { A: '无命中', B: '弱证据', C: '多候选', D: '可直接定' }
const ruleSources = ['common', 'corpus', 'mixed']
const testRoot = 'D:\\folio_test'
const output = fileURLToPath(new URL('../release/rule-eval/', import.meta.url))
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const collator = new Intl.Collator('zh-CN')

function parseCsv(input) {
  const csv = input.replace(/^\uFEFF/u, '')
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/gy
  const rows = []
  let row = []
  while (field.lastIndex < csv.length) {
    const match = field.exec(csv)
    if (!match) throw new Error(`manifest.csv 第 ${rows.length + 1} 行含无效的 CSV 字段`)
    row.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'))
    if (match[3] === ',' && field.lastIndex < csv.length) continue
    if (match[3] === ',') row.push('')
    if (row.length > 1 || row[0] !== '') rows.push(row)
    row = []
  }
  return rows
}

async function findCorpus() {
  const entries = await readdir(testRoot, { withFileTypes: true })
  const candidates = await Promise.all(entries.filter((entry) => entry.isDirectory() && entry.name.startsWith('rule-eval-'))
    .map(async (entry) => {
      const path = join(testRoot, entry.name)
      return { path, created: (await stat(path)).birthtimeMs }
    }))
  candidates.sort((a, b) => b.created - a.created || collator.compare(a.path, b.path))
  if (!candidates.length) throw new Error(`未找到 ${testRoot}\\rule-eval-*，请用 --corpus 指定语料目录`)
  return candidates[0].path
}

async function readCorpus(corpus, dataset) {
  const entries = await readdir(corpus, { withFileTypes: true })
  const manifestInside = entries.some((entry) => entry.name === 'manifest.csv' && entry.isFile())
  const heldOut = dataset !== 'training'
  const manifest = heldOut ? join(dirname(corpus), `${basename(corpus)}-manifest.csv`)
    : join(manifestInside ? corpus : dirname(corpus), 'manifest.csv')
  const files = !heldOut && manifestInside && entries.some((entry) => entry.name === 'files' && entry.isDirectory())
    ? join(corpus, 'files') : corpus
  const [header, ...rows] = parseCsv(await readFile(manifest, 'utf8'))
  const baseColumns = 'relative_path,expected_category,filing_type,notes'
  if (!header || (heldOut
    ? header.slice(0, 6).join(',') !== `${baseColumns},dataset,sha256`
    : header.join(',') !== baseColumns)) {
    throw new Error(`manifest.csv 列名不符合要求：${manifest}`)
  }
  const seen = new Set()
  const samples = []
  let boundaries = 0
  for (const row of rows) {
    const [name, expected, filing, , group, sha256] = row
    if (row.length !== header.length || !name || /[\\/:]/u.test(name) || name === '.' || name === '..' || seen.has(name.toLowerCase())) {
      throw new Error(`manifest.csv 含无效或重复的平铺文件名：${name}`)
    }
    seen.add(name.toLowerCase())
    if (heldOut) {
      if (!expected || !['A', 'B'].includes(group) || !/^[\da-f]{64}$/u.test(sha256)) {
        throw new Error(`留出集样本缺少预期类别、组别或 SHA-256：${name}`)
      }
      if (group === dataset) samples.push({ name, expected, path: join(files, name), sha256 })
      continue
    }
    if (filing === '边界') {
      boundaries += 1
      continue
    }
    if (!categoryToLeaf.has(expected)) throw new Error(`manifest.csv 含未知的期望类别：${expected}`)
    samples.push({ name, expected, path: join(files, name) })
  }
  if (!samples.length) throw new Error(`manifest.csv 中没有可评测的样本：${manifest}`)
  if (heldOut) {
    const allFiles = entries.filter((entry) => entry.isFile() && seen.has(entry.name.toLowerCase()))
    if (allFiles.length !== entries.length || entries.length !== seen.size) throw new Error('留出集目录与平铺清单不一致')
    for (const { path, sha256 } of samples) {
      if (createHash('sha256').update(await readFile(path)).digest('hex') !== sha256) throw new Error(`留出集 SHA-256 不一致：${path}`)
    }
  }
  return { samples, boundaries }
}

function bucket({ matchedSubdirs, isAmbiguous }) {
  if (matchedSubdirs.length === 0) return 'A'
  if (matchedSubdirs.length > 1) return 'C'
  return isAmbiguous ? 'B' : 'D'
}

async function evaluate(sample, history) {
  const { name, expected, path } = sample
  const info = await lstat(path)
  if (!info.isFile()) throw new Error(`样本不是普通文件：${path}`)
  const file = {
    absPath: path, relPath: name, size: info.size, mtimeMs: info.mtimeMs, fileType: classifyFileType(name),
  }
  const { snippet, note } = file.fileType === 'archive' || file.fileType === 'image'
    ? { snippet: '', note: null } : await extractSnippet(path)
  const result = analyzeRuleMatches(file, snippet, note)
  const group = bucket(result)
  const expectedLeaf = categoryToLeaf.get(expected) ?? expected
  const notCovered = !CLASSIFICATION_SUBDIRS.has(expectedLeaf)
  const actual = result.classification.subdir
  const prediction = group === 'A' ? '无命中' : actual === UNCLASSIFIED_GROUP ? '未定' : actual
  const localTopic = group === 'D' && !needsCategoryReview(file, result.classification)
    ? await resolveLocalTopic(dirname(path), canonicalLeaf(actual), history) : undefined
  return { name, expected, expectedLeaf, notCovered, actual, prediction, group, keywords: result.matchedKeywords,
    suggestedTopic: localTopic?.topic ?? '', source: result.ruleSource ?? '' }
}

function candidateTerms(name) {
  const title = basename(name, extname(name)).normalize('NFKC')
  const terms = new Set()
  for (const phrase of title.match(/\p{Script=Han}+/gu) ?? []) {
    const words = [...segmenter.segment(phrase)].map(({ segment }) => segment)
    for (let start = 0; start < words.length; start++) {
      for (let end = start + 1; end <= Math.min(start + 3, words.length); end++) {
        const term = words.slice(start, end).join('')
        if (term.length >= 2 && term.length <= 8) terms.add(term)
      }
    }
  }
  return terms
}

function countCandidates(misses) {
  const byTerm = new Map()
  for (const miss of misses) {
    for (const term of candidateTerms(miss.name)) {
      if (!byTerm.has(term)) byTerm.set(term, [])
      byTerm.get(term).push(miss)
    }
  }
  return [...byTerm].filter(([, matches]) => matches.length >= 2)
    .sort(([a, matchesA], [b, matchesB]) => matchesB.length - matchesA.length || b.length - a.length || collator.compare(a, b))
}

function csv(rows) {
  const cell = (value) => /[",\r\n]/u.test(String(value)) ? `"${String(value).replaceAll('"', '""')}"` : value
  return `\uFEFF${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`
}

function fraction(numerator, denominator) {
  return denominator ? `${numerator} / ${denominator}（${(100 * numerator / denominator).toFixed(2)}%）` : `${numerator} / ${denominator}（不适用）`
}

async function main() {
  const { values } = parseArgs({ options: {
    corpus: { type: 'string' }, 'history-db': { type: 'string' }, 'held-out': { type: 'string' }, dataset: { type: 'string' },
  } })
  const heldOut = Boolean(values['held-out'])
  if (heldOut ? values.corpus || values['history-db'] || !['A', 'B'].includes(values.dataset ?? 'A')
    : values.dataset || values['held-out'] !== undefined) {
    throw new Error('用法：--held-out <平铺目录> [--dataset A|B]；留出评测单独运行')
  }
  const dataset = heldOut ? values.dataset ?? 'A' : 'training'
  const corpus = heldOut ? resolve(values['held-out']) : values.corpus ? resolve(values.corpus) : await findCorpus()
  const { samples, boundaries } = await readCorpus(corpus, dataset)
  await mkdir(output, { recursive: true })
  const prefix = `${basename(corpus)}-${dataset}-${new Date().toISOString().replaceAll(':', '-')}`
  if (dataset === 'B') {
    const frozenHashes = samples.map(({ sha256 }) => sha256).sort().join('\n')
    const key = createHash('sha256').update(frozenHashes).digest('hex')
    try {
      await writeFile(join(output, `held-out-B-${key}.json`), JSON.stringify({ corpus, prefix, startedAt: new Date() }), { flag: 'wx' })
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('该冻结 B 组已启动过最终确认，禁止重复评测')
      throw error
    }
  }
  const results = []
  const db = values['history-db'] ? new (await import('node:sqlite')).DatabaseSync(resolve(values['history-db']), { readOnly: true }) : undefined
  try {
    const history = { db, taskId: '', cache: new Map() }
    for (const sample of samples) results.push(await evaluate(sample, history))
  } finally {
    db?.close()
  }

  const direct = results.filter(({ group }) => group === 'D')
  const fullyOffline = direct.filter(({ suggestedTopic }) => suggestedTopic).length
  const scorable = direct.filter(({ notCovered }) => !notCovered)
  const correct = scorable.filter(({ actual, expectedLeaf }) => actual === expectedLeaf).length
  const uncovered = results.filter(({ notCovered }) => notCovered).length
  const misses = results.filter(({ group }) => group === 'A')
  const candidates = heldOut ? [] : countCandidates(misses)
  const sourceRows = ruleSources.map((source) => {
    const predictions = direct.filter((row) => row.source === source)
    return { source, dataset, direct: predictions.length,
      correct: predictions.filter(({ actual, expectedLeaf }) => actual === expectedLeaf).length }
  })
  // 同一组文件里的重叠切词只展示最长候选，完整明细仍写入 CSV。
  const samplesByCandidate = new Set()
  const shortlist = candidates.filter(([, matches]) => {
    const key = JSON.stringify(matches.map(({ name }) => name))
    if (samplesByCandidate.has(key)) return false
    samplesByCandidate.add(key)
    return true
  })
  const counts = Object.entries(labels).map(([key, label]) => {
    const count = results.filter(({ group }) => group === key).length
    return { 桶: `${key} ${label}`, 数量: count, 占比: fraction(count, results.length) }
  })
  const columns = ['notCovered', '无命中', '未定', ...new Set(results.map(({ prediction }) => prediction)
    .filter((prediction) => prediction !== '无命中' && prediction !== '未定'))]
  const matrix = [...new Set(results.map(({ expected }) => expected))].map((expected) => {
    const row = results.filter((result) => result.expected === expected)
    return [expected, row.length, ...columns.map((column) => row.filter(({ notCovered, prediction }) =>
      column === 'notCovered' ? notCovered : prediction === column).length)]
  })
  const matrixHeader = ['期望类别', '样本数', ...columns]
  const missRows = [['文件名', '桶', '命中的词', '是否含用途词(待填)', '建议类别(待填)', 'source', 'dataset'],
    ...misses.map(({ name, keywords, source }) => [name, 'A 无命中', keywords.join('、'), '', '', source, dataset])]

  console.log(`语料 ${corpus}，共 ${results.length} 条，排除 ${boundaries} 条边界样本`)
  console.table(counts)
  console.log(`覆盖率 ${fraction(direct.length, results.length)}，准确率 ${fraction(correct, direct.length)}，notCovered ${uncovered} 条（D 桶 ${direct.length - scorable.length} 条）`)
  const sourceTable = sourceRows.map((row) => ({ source: row.source, dataset, 覆盖率: fraction(row.direct, results.length), 准确率: fraction(row.correct, row.direct) }))
  console.table(sourceTable)
  console.table([
    { 指标: '规则可定小类', 结果: fraction(direct.length, results.length) },
    { 指标: '其中能定大类', 结果: fraction(fullyOffline, direct.length) },
    { 指标: '完全离线可定', 结果: fraction(fullyOffline, results.length) },
  ])
  if (direct.length !== scorable.length) console.log(`仅限现有类目的规则准确率 ${fraction(correct, scorable.length)}`)
  console.log('混淆矩阵中的 notCovered 为独立计数，其余列按规则实际输出计数。')
  console.table(matrix.map((row) => Object.fromEntries(matrixHeader.map((key, index) => [key, row[index]]))))
  console.log('未命中清单（前 20 条）')
  console.log(csv(missRows.slice(0, 21)).slice(1).trimEnd())
  if (!heldOut) console.log(`A 桶文件名待人工确认的高频候选（按文件数）：${shortlist.slice(0, 10)
    .map(([term, matches]) => `${term} ${matches.length}`).join('、') || '没有重复出现的候选'}`)

  await Promise.all([
    writeFile(join(output, `${prefix}-metrics.json`), JSON.stringify({ dataset, total: results.length, direct: direct.length, correct, sources: sourceRows }, null, 2)),
    writeFile(join(output, `${prefix}-sources.csv`), csv([['source', 'dataset', '覆盖率', '准确率'],
      ...sourceTable.map((row) => [row.source, dataset, row.覆盖率, row.准确率])])),
    writeFile(join(output, `${prefix}-summary.csv`), csv([
      ['指标', '数量/值'], ...counts.map((row) => [row.桶, row.占比]), ['边界（排除）', boundaries],
      ['覆盖率', fraction(direct.length, results.length)], ['准确率', fraction(correct, direct.length)],
      ['notCovered', uncovered], ['D 桶 notCovered', direct.length - scorable.length],
      ['规则可定小类', fraction(direct.length, results.length)], ['其中能定大类', fraction(fullyOffline, direct.length)],
      ['完全离线可定', fraction(fullyOffline, results.length)],
    ])),
    writeFile(join(output, `${prefix}-results.csv`), csv([
      ['文件名', '期望类别', '桶', '规则小类', 'suggestedTopic', 'source', 'dataset'],
      ...results.map(({ name, expected, group, prediction, suggestedTopic, source }) => [name, expected, group, prediction, suggestedTopic, source, dataset]),
    ])),
    writeFile(join(output, `${prefix}-confusion.csv`), csv([matrixHeader, ...matrix])),
    writeFile(join(output, `${prefix}-unmatched.csv`), csv(missRows)),
    ...(!heldOut ? [writeFile(join(output, `${prefix}-candidates.csv`), csv([
      ['词', '出现文件数', '期望类别', '文件名'], ...candidates.map(([term, matches]) => [term, matches.length,
        [...new Set(matches.map(({ expected }) => expected))].join('、'), matches.map(({ name }) => name).join(' | ')]),
    ]))] : []),
  ])
  console.log(`已写入 ${output}`)
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
