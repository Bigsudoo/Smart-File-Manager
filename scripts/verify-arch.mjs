import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('../', import.meta.url))
const baselinePath = 'scripts/arch-baseline.json'
const servicePath = 'src/domain/service.ts'
const taskStatePath = 'src/domain/task-state.ts'
const taskStateUpdateLimit = 7
const supervisorPath = 'src/domain/model-supervisor.ts'
const classifyPath = 'src/domain/classify.ts'
const ruleLimit = 120
const baselineKeys = ['serviceLines', 'taskUpdates', 'proposalUpdates', 'proposalWrites']
const violations = []

function git(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.error) throw result.error
  return result
}

function parseBaseline(text, label) {
  const baseline = JSON.parse(text)
  if (!baseline || typeof baseline !== 'object' || Object.keys(baseline).length !== baselineKeys.length ||
    baselineKeys.some((key) => !Number.isSafeInteger(baseline[key]) || baseline[key] < 0)) {
    throw new Error(`${label}必须包含 ${baselineKeys.join('、')} 四个非负整数`)
  }
  return baseline
}

function headBaseline() {
  const result = git(['show', `HEAD:${baselinePath}`])
  if (result.status === 0) return parseBaseline(result.stdout, 'HEAD 基线')
  // 只有 HEAD 确实没有这份文件才允许初始化。其他 Git 错误应当阻止检查通过。
  const entry = git(['ls-tree', '--name-only', 'HEAD', '--', baselinePath])
  if (entry.status === 0 && entry.stdout.trim() === '') return null
  throw new Error(result.stderr.trim() || '无法读取 HEAD 中的架构基线')
}

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* sourceFiles(path)
    else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name)) yield path
  }
}

function lineAt(text, index) {
  return text.slice(0, index).split('\n').length
}

function locate(text, path, pattern) {
  return [...text.matchAll(pattern)].map((match) => `${path}:${lineAt(text, match.index)}`)
}

function checkBudget(locations, limit, label) {
  console.log(`${label}：${locations.length} / 基线 ${limit}`)
  for (const location of locations.slice(limit)) violations.push(`${location} ${label}超过基线 ${limit}`)
}

function checkRuleBudget(text) {
  function countEntries(path, sourceText, identifier) {
    const source = ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest)
    const declaration = source.statements.filter(ts.isVariableStatement)
      .flatMap(statement => [...statement.declarationList.declarations])
      .find(({ name }) => ts.isIdentifier(name) && name.text === identifier)
    const init = declaration?.initializer
    const array = init && ts.isAsExpression(init) ? init.expression : init
    if (!array || !ts.isArrayLiteralExpression(array) || array.elements.some(ts.isSpreadElement)) {
      violations.push(path + ':1 无法按条目检查 ' + identifier + '，请保留可直接计数的数组')
      return 0
    }
    return array.elements.length
  }
  const catalog = 'src/domain/category-catalog.ts'
  const base = countEntries(classifyPath, text, 'RULES')
  const extra = countEntries(catalog, readFileSync(join(root, catalog), 'utf8'), 'PURPOSES')
  console.log('分类规则条目数：' + (base + extra) + ' / 上限 ' + ruleLimit)
  if (base + extra > ruleLimit) violations.push('分类规则超过 ' + ruleLimit + ' 条，请合并同义词')
}

const sqlIdentifier = '[\\w$]+|"[^"\\r\\n]+"|`[^`\\r\\n]+`|\\[[^\\]\\r\\n]+\\]'
const conflictClause = '(?:OR\\s+(?:ROLLBACK|ABORT|FAIL|IGNORE|REPLACE)\\s+)?'
const table = (name) => `(?:(?:${sqlIdentifier})\\s*\\.\\s*)?(?:"${name}"|\`${name}\`|\\[${name}\\]|${name})(?![\\w$])`
const update = (name) => `\\bUPDATE\\s+${conflictClause}${table(name)}(?:\\s+AS\\s+(?:${sqlIdentifier}))?\\s+SET\\b`
const taskUpdate = new RegExp(update('tasks'), 'gi')
const proposalUpdate = new RegExp(update('proposals'), 'gi')
const proposalWrite = new RegExp([
  update('proposals'),
  `\\b(?:INSERT\\s+${conflictClause}|REPLACE\\s+)INTO\\s+${table('proposals')}`,
  `\\bDELETE\\s+FROM\\s+${table('proposals')}`,
].join('|'), 'gi')

function verify() {
  const baselineText = readFileSync(join(root, baselinePath), 'utf8')
  const baseline = parseBaseline(baselineText, '工作区基线')
  const committed = headBaseline()
  for (const key of baselineKeys) {
    if (committed && baseline[key] > committed[key]) {
      const line = lineAt(baselineText, baselineText.indexOf(`"${key}"`))
      violations.push(`${baselinePath}:${line} ${key} 不允许增加：HEAD 基线 ${committed[key]} / 工作区基线 ${baseline[key]}`)
    }
  }

  const taskUpdates = []
  const taskStateUpdates = []
  const proposalUpdates = []
  const proposalWrites = []
  let serviceLines
  for (const file of sourceFiles(join(root, 'src'))) {
    const path = relative(root, file).split(sep).join('/')
    const text = readFileSync(file, 'utf8')
    const lines = text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n'))
    if (path === classifyPath) checkRuleBudget(text)
    if (path === servicePath) serviceLines = lines
    else if (path.endsWith('.ts') && lines > 800) violations.push(`${path}:801 TypeScript 文件共 ${lines} 行，超过 800 行`)

    if (path !== supervisorPath) {
      for (const location of locate(text, path, /\bnew\s+OpenAIClient\s*\(/g)) {
        violations.push(`${location} 只有 ${supervisorPath} 可以创建 OpenAIClient`)
      }
    }
    for (const location of locate(text, path, taskUpdate)) {
      if (path === taskStatePath) taskStateUpdates.push(location)
      else {
        taskUpdates.push(location)
        violations.push(`${location} 只有 ${taskStatePath} 可以 UPDATE tasks SET`)
      }
    }
    proposalUpdates.push(...locate(text, path, proposalUpdate))
    proposalWrites.push(...locate(text, path, proposalWrite))
  }

  console.log(`${servicePath} 行数：${serviceLines ?? '未找到'} / 基线 ${baseline.serviceLines}`)
  if (serviceLines === undefined) violations.push(`${servicePath}:1 缺少任务门面文件`)
  else if (serviceLines > baseline.serviceLines) {
    violations.push(`${servicePath}:${baseline.serviceLines + 1} 文件共 ${serviceLines} 行，超过基线 ${baseline.serviceLines}`)
  }
  checkBudget(taskUpdates, baseline.taskUpdates, 'UPDATE tasks SET（task-state.ts 之外）')
  checkBudget(taskStateUpdates, taskStateUpdateLimit, 'UPDATE tasks SET（task-state.ts）')
  checkBudget(proposalUpdates, baseline.proposalUpdates, 'UPDATE proposals SET')
  checkBudget(proposalWrites, baseline.proposalWrites, 'proposals 写语句总数（INSERT + UPDATE + DELETE）')
}

try {
  verify()
} catch (error) {
  violations.push(`${baselinePath}:1 ${error instanceof Error ? error.message : String(error)}`)
}

if (violations.length > 0) {
  for (const message of violations) console.error(message)
  process.exitCode = 1
} else {
  console.log('架构检查通过')
}
