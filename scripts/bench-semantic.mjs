/** FR-06、NFR-P-02：以模拟延迟比较向量辅助分类，运行时只使用注入的本机模型替身。 */
import assert from 'node:assert/strict'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { openDatabase } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, seedConfirmedProposal } from '../test/helpers.ts'

const outputDir = new URL('../release/', import.meta.url)
const outputFile = new URL('bench-semantic.json', outputDir)
const embeddingModel = 'qwen3-embedding:0.6b'
const categoryCount = 8
const scenarios = [
  { id: 'A', name: '同质·冷启动', distinct: false, history: false },
  { id: 'B', name: '同质·有历史', distinct: false, history: true },
  { id: 'C', name: '异质', distinct: true, history: false },
  { id: 'D', name: '小批量', distinct: false, history: false, files: 20 },
]
const fragments = [
  '清晨山谷里的薄雾逐渐散去，溪岸石块颜色深浅不一，水面下可以看到细小的游鱼。',
  '沿海地区今日有阵风，潮水午后开始上涨，远处海面从灰蓝渐渐变成深蓝。',
  '陶土加水揉匀后沿转盘中心缓慢拉高，待坯体阴干，再用柔软的布擦去表面的粉尘。',
  '蔬菜切成大小一致的块，在滚水里短暂浸煮，捞出后放凉，再加入少量盐和香草。',
  '迁徙的鸟群顺着河岸飞过，停在浅滩边休息，太阳落山前再沿着水面继续向南。',
  '午后的集市沿石板路铺开，小摊上摆着各色布料，行人从桥下台阶慢慢涌上来。',
  '晴夜里抬头能看见几颗明亮的星，等眼睛适应黑暗后，地平线附近的暗星也逐渐显现。',
  '种子均匀洒在疏松的土层中，表面薄覆细土，待幼苗长出真叶后逐步增加光照。',
]

function readOptions() {
  const defaults = { files: '105', 'classify-ms': '300', 'embed-ms': '30', repeat: '3', seed: '42' }
  const { values } = parseArgs({
    options: Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, { type: 'string', default: value }])),
  })
  const limits = {
    files: [1, 100_000], 'classify-ms': [0, 2_147_483_647], 'embed-ms': [0, 2_147_483_647],
    repeat: [1, Number.MAX_SAFE_INTEGER], seed: [0, 0xffffffff],
  }
  const options = {}
  for (const [key, [min, max]] of Object.entries(limits)) {
    const value = Number(values[key])
    if (!/^\d+$/.test(values[key]) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error('--' + key + ' 须为 ' + min + ' 至 ' + max + ' 的整数')
    }
    options[key] = value
  }
  return options
}

function seededRandom(seed) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

function categoryOf(fileName) {
  return fileName.split('-', 1)[0]
}

function dot(left, right) {
  let result = 0
  for (let index = 0; index < left.length; index += 1) result += left[index] * right[index]
  return result
}

function randomUnitVector(random, previous) {
  // 定长的随机正负分量构成单位向量。拒绝过于相近的样本，避免异质场景误触发分组。
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = Array.from({ length: 256 }, () => (random() < 0.5 ? -1 : 1) / 16)
    if (previous.every((vector) => dot(candidate, vector) < 0.5)) return candidate
  }
  throw new Error('无法生成余弦相似度低于 0.5 的异质向量')
}

async function makeCorpus(root, scenario, options) {
  const random = seededRandom(options.seed)
  const count = scenario.files ?? options.files
  const vectors = new Map()
  const distinctVectors = []
  const files = new Map()
  for (let index = 0; index < count; index += 1) {
    const group = index % categoryCount
    const category = scenario.distinct ? 'kind' + String(index).padStart(6, '0') : 'group' + group
    if (!vectors.has(category)) {
      const vector = scenario.distinct ? randomUnitVector(random, distinctVectors)
        : Array.from({ length: categoryCount }, (_, axis) => Number(axis === group))
      vectors.set(category, vector)
      if (scenario.distinct) distinctVectors.push(vector)
    }
    const name = category + '-item' + String(index).padStart(6, '0') + '.txt'
    const text = fragments[group] + ' 附录编号 ' + Math.floor(random() * 0xffffffff).toString(16)
    assert.ok(text.length >= 40)
    files.set(name, { category, text })
    await writeFile(join(root, name), text, 'utf8')
  }
  return { files, vectors }
}

function addHistory(db, root, corpus) {
  const sampleByCategory = new Map()
  for (const sample of corpus.files.values()) sampleByCategory.set(sample.category, sample.text)
  const update = db.prepare('UPDATE proposals SET snippet = ? WHERE id = ?')
  for (const [category, snippet] of sampleByCategory) {
    for (let sample = 0; sample < 3; sample += 1) {
      const name = category + '-historical' + sample + '.txt'
      const { proposalId } = seedConfirmedProposal(db, {
        taskId: 'history-task-' + name,
        fileId: 'history-file-' + name,
        proposalId: 'history-proposal-' + name,
        fromPath: join(root, name),
        toPath: join(root, category, name),
      })
      update.run(snippet, proposalId)
    }
  }
}

function createClient(withEmbed, corpus, options, counters) {
  const common = {
    async test() {
      return { ok: true, latencyMs: 0, error: null }
    },
    async listModels() {
      return [embeddingModel]
    },
    async classify(files) {
      counters.llmBatches += 1
      counters.llmFiles += files.length
      await delay(options['classify-ms'])
      return files.map(({ fileName }, index) => {
        const category = corpus.files.get(fileName)?.category
        assert.ok(category, '分类收到未知文件 ' + fileName)
        return { fileIndex: index + 1, subdir: category, topic: null, keywords: [], confidenceTier: 'medium', reason: '模拟用途 ' + category }
      })
    },
  }
  if (!withEmbed) return common
  return {
    ...common,
    async embedTexts(model, input) {
      assert.equal(model, embeddingModel)
      counters.embeddingBatches += 1
      counters.embeddingTexts += input.length
      await delay(options['embed-ms'])
      return input.map((text) => {
        const fileName = text.split('\n', 1)[0]
        const vector = corpus.vectors.get(categoryOf(fileName))
        assert.ok(vector, '向量服务收到未知类别 ' + fileName)
        return vector
      })
    },
  }
}

function observePlan(service, counters) {
  // 仅在基准实例上观察实际返回值，保留原方法、入参、结果和执行路径。
  const prepare = service.prepareSemanticPlan.bind(service)
  service.prepareSemanticPlan = async (...args) => {
    const plan = await prepare(...args)
    counters.matches += plan.matches.length
    counters.groups += plan.groups.length
    counters.groupMembers += plan.groups.reduce((sum, group) => sum + group.length, 0)
    return plan
  }
}

function readProposals(service, taskId) {
  const items = []
  let cursor
  do {
    const page = service.listProposals(taskId, { limit: 1000, cursor })
    items.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  return items
}

async function runPath(root, scenario, corpus, options, withEmbed) {
  const db = openDatabase(':memory:')
  const counters = {
    llmBatches: 0, llmFiles: 0, embeddingBatches: 0, embeddingTexts: 0,
    matches: 0, groups: 0, groupMembers: 0, inherited: 0,
  }
  try {
    if (scenario.history) addHistory(db, root, corpus)
    const client = createClient(withEmbed, corpus, options, counters)
    const service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, () => client)
    service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:1/v1', model: 'bench-fake' })
    observePlan(service, counters)
    const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
    const timeout = 30_000 + corpus.files.size * (options['classify-ms'] + options['embed-ms'])
    const started = performance.now()
    const scan = await scanAndWait(service, task.id, timeout)
    const elapsedMs = performance.now() - started
    assert.equal(scan.status, 'completed', scan.failure ?? '扫描未完成')
    const proposals = readProposals(service, task.id)
    counters.inherited = proposals.filter(({ reason }) => reason.startsWith('本地语义分组，两份代表文件分类一致')).length
    return { elapsedMs, ...counters, targets: new Map(proposals.map(({ fileName, targetPath }) => [fileName, targetPath])) }
  } finally {
    db.close()
  }
}

function compareTargets(scenario, expected, actual) {
  const differences = []
  let count = 0
  for (const name of new Set([...expected.keys(), ...actual.keys()])) {
    if (expected.get(name) === actual.get(name)) continue
    count += 1
    if (differences.length < 20) differences.push({ fileName: name, baseline: expected.get(name) ?? null, vector: actual.get(name) ?? null })
  }
  if (count === 0) return
  console.error(scenario + ' 分类路径存在 ' + count + ' 条差异（最多显示 20 条）')
  console.table(differences)
  throw new Error('分类正确性闸门未通过')
}

function validateScenario(scenario, root, corpus, baseline, vector) {
  compareTargets(scenario.id, baseline.targets, vector.targets)
  const expected = new Map([...corpus.files].map(([name, { category }]) => [name, join(root, category, name)]))
  compareTargets(scenario.id + ' 与语料预期', expected, vector.targets)
  const count = corpus.files.size
  assert.equal(baseline.embeddingBatches, 0)
  assert.equal(baseline.llmFiles, count)
  assert.equal(vector.llmFiles + vector.matches + vector.inherited, count)
  if (count < 32) {
    assert.equal(vector.embeddingBatches, 0)
  } else {
    assert.ok(vector.embeddingBatches > 0)
    if (scenario.history) assert.equal(vector.matches, count)
    else if (scenario.distinct) assert.equal(vector.groups + vector.matches, 0)
    else assert.ok(vector.groups > 0 && vector.inherited > 0)
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

function summarize(scenario, path, files, runs) {
  const medians = Object.fromEntries(Object.keys(runs[0]).map((key) => [key, median(runs.map((run) => run[key]))]))
  return { scenario: scenario.id + ' ' + scenario.name, path, files, repetitions: runs.length, ...medians, correctness: '通过' }
}

async function main() {
  const options = readOptions()
  const temp = await makeTempDir('folio-bench-semantic-')
  const results = []
  const rows = []
  try {
    const canonicalTemp = await realpath(temp)
    for (const scenario of scenarios) {
      const root = join(canonicalTemp, scenario.id)
      await mkdir(root)
      const corpus = await makeCorpus(root, scenario, options)
      const runs = { withoutEmbed: [], withEmbed: [] }
      // 预热不入统计。正式测量交替先跑路径，避免固定顺序偏向热缓存。
      for (let round = 0; round <= options.repeat; round += 1) {
        const order = round % 2 === 0 ? ['withoutEmbed', 'withEmbed'] : ['withEmbed', 'withoutEmbed']
        const pair = {}
        for (const path of order) pair[path] = await runPath(root, scenario, corpus, options, path === 'withEmbed')
        validateScenario(scenario, root, corpus, pair.withoutEmbed, pair.withEmbed)
        if (round === 0) continue
        for (const path of order) {
          const { targets, ...measurement } = pair[path]
          runs[path].push(measurement)
        }
      }
      const baseline = summarize(scenario, 'withoutEmbed', corpus.files.size, runs.withoutEmbed)
      const vector = summarize(scenario, 'withEmbed', corpus.files.size, runs.withEmbed)
      const changePercent = (vector.elapsedMs - baseline.elapsedMs) / baseline.elapsedMs * 100
      for (const measurement of [baseline, vector]) {
        const { elapsedMs, path, ...fields } = measurement
        rows.push({ ...fields, path, elapsedMs: Number(elapsedMs.toFixed(2)), changePercent: path === 'withEmbed' ? Number(changePercent.toFixed(2)) : null })
      }
      results.push({ id: scenario.id, runs })
    }
  } finally {
    await cleanup(temp)
  }
  const scope = '合成语料和模拟模型延迟下的相对比较'
  console.log(scope)
  console.log(JSON.stringify(options))
  console.table(rows)
  await mkdir(outputDir, { recursive: true })
  await writeFile(outputFile, JSON.stringify({ scope, options, rows, results }, null, 2) + '\n')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
