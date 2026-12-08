/** FR-05、FR-06：统计显式授权目录的枚举结果和文件名规则证据。 */
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalLeaf } from '../src/domain/category-topics.ts'
import { analyzeRuleMatches } from '../src/domain/classify.ts'
import { OFFICE_MAX_BYTES, PDF_MAX_BYTES } from '../src/domain/content.ts'
import { emptyExclusions, isWithin } from '../src/domain/paths.ts'
import { buildProtectedPolicy } from '../src/domain/policy.ts'
import { walkRoot } from '../src/domain/scan.ts'
import { isTextLike } from '../src/shared/text-extract.mjs'

const testRoot = 'D:\\folio_test'
const includeTypes = ['document', 'archive', 'image', 'video', 'other']
const sizeBuckets = [
  ['1', 1, 1], ['2', 2, 2], ['3–5', 3, 5],
  ['6–9', 6, 9], ['10–19', 10, 19], ['20+', 20, Infinity],
]

function shanghaiTimestamp() {
  const now = new Date()
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(now)
  const { year, month, day, hour, minute, second } = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return { date: year + month + day, time: hour + minute + second + '-' + String(now.getMilliseconds()).padStart(3, '0') }
}

async function defaultRoot(date) {
  const directoryCorpus = join(testRoot, '目录语料-' + date)
  try {
    await stat(directoryCorpus)
    return directoryCorpus
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    console.warn('目录语料未生成或当天目录不存在，统计已可能被整理过的 184 份语料路径。')
    return join(testRoot, '真实文本-100份-20261206-1225')
  }
}

function mayHaveText(file, extension) {
  if (!file.size || (file.fileType !== 'document' && file.fileType !== 'other')) return false
  if (extension === '.pdf') return file.size <= PDF_MAX_BYTES
  if (extension === '.docx') return true
  if (['.doc', '.xls', '.xlsx', '.pptx'].includes(extension)) return file.size <= OFFICE_MAX_BYTES
  return isTextLike(file.absPath)
}

function addCount(counts, key) {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

function maxCount(counts) {
  return Math.max(0, ...counts.values())
}

function summarizeDirectory(dir, files) {
  const types = new Map()
  const extensions = new Map()
  const leaves = new Map()
  const exclusive = new Map()
  let ruleDecided = 0
  let ambiguous = 0
  let usableText = 0

  for (const file of files) {
    const extension = extname(file.absPath).toLowerCase()
    addCount(types, file.fileType)
    addCount(extensions, extension)
    const analysis = analyzeRuleMatches(file)
    if (analysis.matchedSubdirs.length === 1 && !analysis.isAmbiguous) ruleDecided++
    if (analysis.isAmbiguous) ambiguous++
    if (mayHaveText(file, extension)) usableText++
    const candidates = [...new Set(analysis.matchedSubdirs.map(canonicalLeaf))]
    for (const leaf of candidates) addCount(leaves, leaf)
    if (candidates.length === 1) addCount(exclusive, candidates[0])
  }

  const ranked = [...leaves].sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b, 'zh-CN'))
  const [topLeaf, topCount] = ranked[0] ?? ['', 0]
  // fileCount 包含直接位于该目录的全部枚举文件，包括图片、压缩包及其他类型；
  // 不含后代目录的文件，空目录不参与分桶。根直属文件用 "." 表示。
  // typeRatio 分母是 fileCount，PDF/DOCX/XLSX/MD 均为 document。
  // extRatio 使用小写扩展名，PDF 和 DOCX 分计，无扩展名也作为一个桶。
  // ruleDecided 仅计唯一命中且非歧义；ambiguous 直接采用文件名分析的歧义标志，
  // 含零命中、空文件和类型兜底文件，和入模候选数采用不同口径。
  // usableText 是据大小和可解析格式得到的近似值，不读取正文、不做 OCR。
  // PDF 有字节不代表有文字层，Office 文件也可能损坏或没有正文。
  // distinctLeafCandidates 统计所有命中小类经 canonicalLeaf 归一后的种数。
  // topLeaf 以各小类命中的文件数排名，同一文件对同一小类最多贡献一次。
  // 并列时按中文排序取首项。topLeafShare 分母为该目录全部文件。
  return {
    dir,
    fileCount: files.length,
    typeRatio: maxCount(types) / files.length,
    extRatio: maxCount(extensions) / files.length,
    ruleDecided,
    ambiguous,
    usableText,
    distinctLeafCandidates: leaves.size,
    topLeaf,
    topLeafShare: topCount / files.length,
    candidates: ranked.map(([leaf, count]) => ({ leaf, count, exclusive: exclusive.get(leaf) ?? 0 })),
  }
}

function totals(rows) {
  return { directories: rows.length, files: rows.reduce((count, row) => count + row.fileCount, 0) }
}

const detailColumns = [
  'dir', 'fileCount', 'typeRatio', 'extRatio', 'ruleDecided', 'ambiguous',
  'usableText', 'distinctLeafCandidates', 'topLeaf', 'topLeafShare',
]
const ratioFields = new Set(['typeRatio', 'extRatio', 'topLeafShare'])
const csvCell = (value) => '"' + String(value).replaceAll('"', '""') + '"'

async function main(args) {
  if (args.length > 1 || args[0]?.startsWith('-')) {
    throw new Error('用法：node scripts/eval-directory-groups.mjs [授权根目录]')
  }
  const { date, time } = shanghaiTimestamp()
  const root = await realpath(args[0] ?? await defaultRoot(date))
  if (!(await stat(root)).isDirectory()) throw new Error('授权路径必须是目录：' + root)
  const policy = buildProtectedPolicy()
  const { files, stats } = await walkRoot(root, {
    includeTypes, exclusions: emptyExclusions(), policy, maxFiles: 100_000,
  })
  if (stats.truncated) throw new Error('枚举达到 100000 份文件的上限，停止输出不完整分布。')

  const byDirectory = new Map()
  for (const file of files) {
    const dir = relative(root, dirname(file.absPath)) || '.'
    const group = byDirectory.get(dir) ?? []
    group.push(file)
    byDirectory.set(dir, group)
  }
  const rows = [...byDirectory].map(([dir, group]) => summarizeDirectory(dir, group))
    .sort((a, b) => a.dir.localeCompare(b.dir, 'zh-CN'))
  const sizeDistribution = sizeBuckets.map(([bucket, min, max]) => ({
    bucket, ...totals(rows.filter(({ fileCount }) => fileCount >= min && fileCount <= max)),
  }))
  // 分开计算两套占比分布。比较使用原始比例，CSV 四舍五入仅用于展示。
  const ratios = [
    ['[0%, 50%)', 0, 0.5], ['[50%, 80%)', 0.5, 0.8],
    ['[80%, 100%)', 0.8, 1], ['100%', 1, Infinity],
  ]
  const ratioDistribution = ratios.map(([bucket, min, max]) => ({
    bucket,
    fileType: totals(rows.filter(({ typeRatio }) => typeRatio >= min && typeRatio < max)),
    extension: totals(rows.filter(({ extRatio }) => extRatio >= min && extRatio < max)),
  }))
  const coverage = sizeBuckets.map(([, minFiles]) => ({
    minFiles,
    fileType: totals(rows.filter(({ fileCount, typeRatio }) => fileCount >= minFiles && typeRatio >= 0.8)),
    extension: totals(rows.filter(({ fileCount, extRatio }) => fileCount >= minFiles && extRatio >= 0.8)),
  }))
  // 两个候选可能来自同一个歧义文件。保留命中数与唯一候选数供人工区分。
  const mixedCandidateDirectories = rows.filter(({ distinctLeafCandidates }) => distinctLeafCandidates >= 2)
  const release = fileURLToPath(new URL('../release/', import.meta.url))
  const base = join(release, 'dir-eval')
  await mkdir(base, { recursive: true })
  if (!isWithin(await realpath(base), release)) {
    throw new Error('统计输出路径越出 release。')
  }
  const output = join(base, date + '-' + time)
  await mkdir(output)
  const csv = [detailColumns.join(','), ...rows.map((row) => detailColumns.map((key) =>
    ratioFields.has(key) ? row[key].toFixed(6) : typeof row[key] === 'number' ? row[key] : csvCell(row[key]),
  ).join(','))].join('\r\n') + '\r\n'
  const report = {
    root, stats, totals: totals(rows), usableTextIsEstimate: true, rulesUseFileNamesOnly: true,
    sizeDistribution, ratioDistribution, coverage, mixedCandidateDirectories,
  }
  await Promise.all([
    writeFile(join(output, 'directories.csv'), '\uFEFF' + csv, { flag: 'wx' }),
    writeFile(join(output, 'summary.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' }),
  ])

  const tableRows = (list) => list.map(({ fileType, extension, ...row }) => ({
    ...row, fileType目录: fileType.directories, fileType文件: fileType.files,
    扩展名目录: extension.directories, 扩展名文件: extension.files,
  }))
  console.log(`语料 ${root}，${rows.length} 个含文件目录、${files.length} 份文件。正文列为元数据近似值。`)
  console.log('目录大小分桶')
  console.table(sizeDistribution)
  console.log('单类型占比')
  console.table(tableRows(ratioDistribution))
  console.log('文件数 ≥ N 且单类型占比 ≥80% 的覆盖')
  console.table(tableRows(coverage))
  console.log('多用途候选目录（各候选命中数 / 其中唯一候选数）')
  console.table(mixedCandidateDirectories.map(({ dir, typeRatio, extRatio, candidates }) => ({
    dir, typeRatio, extRatio, 看似同质: typeRatio >= 0.8 || extRatio >= 0.8,
    用途线索: candidates.map(({ leaf, count, exclusive }) => `${leaf} ${count}/${exclusive}`).join('、'),
  })))
  console.log('逐目录明细和汇总：' + output)
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
