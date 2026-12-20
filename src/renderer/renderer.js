/**
 * 渲染层：整理工作台 / 规则 / 设置。
 *
 * 分层约束（AGENTS.md §2.1）：本文件不得使用任何 Node 能力，也不直接访问文件系统；
 * 目录只能经系统选择器获得（FR-01）；勾选/确认/排除只写数据库，扫描与预览阶段
 * 都不碰物理层（BR-01）。导航结构参照 docs/design 的信息架构设计。
 */

const $ = (id) => document.getElementById(id)

const PAGE_META = {
  collisions: { title: '处理同名文件', sub: '对比内容后选择处理方式，确认执行前文件保持原位' },
  organize: { title: '整理', sub: '授权目录 → 扫描 → 预览 → 执行 → 撤销' },
  search: { title: '查找', sub: '已整理记录 / 已授权索引目录 · 本地检索' },
  records: { title: '记录', sub: '任务历史 · 变更清单 · 就地撤销' },
  rules: { title: '规则', sub: '命名模板 · 正文改名 · 长期排除' },
  settings: { title: '设置', sub: '模型与通知 · 运行状态' },
}

const TASK_LABEL = {
  authorized: '已授权',
  scanning: '扫描中',
  analyzing: '分析中',
  ready: '待确认',
  executing: '执行中',
  completed: '已完成',
  partially_failed: '部分失败',
  cancelled: '已取消',
  reverted: '已撤销',
  draft: '草稿',
}

const TIER_LABEL = { high: '依据充分', medium: '依据一般', low: '需复核', reviewed: '已复核' }
const STATUS_LABEL = { pending: '待确认', confirmed: '已确认', excluded: '已排除', conflict: '同名冲突' }

/** 错误码 → 人话（结果页展示「发生了什么」）。 */
const ERROR_HINTS = {
  E_NAME_CONFLICT: '目标已存在同名文件',
  E_PERMISSION_DENIED: '没有写入权限（可能被杀毒软件、策略或受限环境拦截）',
  E_FILE_OCCUPIED: '文件被其他程序占用',
  E_HASH_MISMATCH: '复制后哈希不一致，已回滚',
  E_UNDO_WINDOW_EXPIRED: '已超出撤销窗口',
  E_UNDO_CONFLICT: '文件已被修改或被占用，无法安全撤销',
  E_PATH_OUT_OF_SCOPE: '目标超出授权范围',
  E_PATH_PROTECTED: '目标命中受保护目录',
  E_PATH_EXCLUDED: '目标命中排除项',
  E_TASK_STATE_INVALID: '任务状态不允许该操作',
  E_SOURCE_CHANGED: '源文件已变化，请重新扫描并确认',
  E_MOVE_STATE_UNKNOWN: '无法核实移动结果，请人工核对原位置和目标位置',
  E_FILE_LOST: '源文件不存在',
  E_INTERNAL: '内部错误',
}

function explainError(code) {
  return code ? ERROR_HINTS[code] ?? '' : ''
}

const state = {
  dirs: [],
  exclusions: { dirs: [], keywords: [], extensions: [] },
  scanning: false,
  busy: false,
  taskId: null,
  taskStatus: null,
  previewScopeRoots: [],
  proposals: [],
  counts: null,
  executionReadyCount: 0,
  conflicts: [],
  selected: new Set(),
  selectionReady: false,
  lastExecutionId: null,
  revertedBatchIds: new Set(),
  filter: 'all',
  records: [],
  indexes: [],
  exclusionRules: [],
  page: 'organize',
  step: 1,
  hasResult: false,
  sourceRoot: null,
  folderTrail: [],
  folderTerms: [],
  categoryTree: null,
  reviewedConflicts: new Set(),
  conflictPolicy: 'skip',
  suggestNamesFromContent: false,
  resultItems: [],
  resultPage: 0,
  resultTree: null,
  resultFolder: null,
  category: null,
  visibleItems: [],
  previewGroupsCollapsed: false,
  previewGroupOverrides: new Set(),
  recordItemFilter: 'all',
  recordDetail: null,
  scanJobStatus: null,
}
const previewGroupSelections = new WeakMap()

/* ---------------- 基础工具 ---------------- */

async function invoke(action, payload) {
  const result = await window.folio.invoke(action, payload)
  if (result.status >= 400) {
    const problem = result.body ?? {}
    const details = problem.details ?? {}
    const pathHint = typeof details.root === 'string' ? `（${details.root}）` : ''
    throw new Error(`${problem.code ?? 'ERROR'}${pathHint}：${problem.message ?? '请求失败'}`)
  }
  return result.body
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function setStatus(text) {
  $('status').textContent = text
  if (state.scanning) $('analysis-summary').textContent = text
}

/** FR-16：按 incrementalNotify 设置由主进程决定是否弹出；这里只发请求。 */
async function notifyUser(title, body) {
  try {
    await invoke('POST /v1/system/notify', { title, body })
  } catch {
    // 通知失败不影响任务
  }
}

function setRulesStatus(text) {
  $('rules-status').textContent = text
}

function setExclusionStatus(text) {
  $('exclusion-status').textContent = text
}

/* ---------------- 导航 ---------------- */

function showPage(name) {
  if (!$('drawer').hidden) closeDrawer()
  window.scrollTo(0, 0)
  state.page = name
  for (const item of document.querySelectorAll('#nav .nav-item[data-page]')) {
    const current = item.dataset.page === (name === 'collisions' ? 'organize' : name)
    item.classList.toggle('is-active', current)
    if (current) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
  }
  for (const page of document.querySelectorAll('.page')) {
    page.hidden = page.dataset.page !== name
  }
  $('content').dataset.page = name
  updateExplorer()
  if (name === 'records') {
    void loadRecords()
    if ($('recovery-review').open) void loadRecoveryReviews()
  }
  if (name === 'search') void loadIndexes()
  if (name === 'settings') void checkHealth()
}

const stepCards = ['auth-card', 'analysis-card', 'preview-card', 'result-card']

function showStep(step) {
  if (step !== 3 && !$('drawer').hidden) closeDrawer()
  state.step = step
  updateStepbar()
  if (state.page === 'organize') window.scrollTo(0, 0)
}

function updateStepbar() {
  const step = state.step
  $('categories').hidden = step !== 3
  $('source-tabs').hidden = step !== 3 || state.previewScopeRoots.length < 2
  const remaining = state.proposals.filter(item => !item.attempted && ['pending','confirmed','conflict'].includes(item.status))
  $('continue-sources').hidden = !state.hasResult || state.taskStatus !== 'ready' || !remaining.length
  $('continue-sources').textContent = '继续整理（剩余 ' + remaining.length + ' 份）'
  $('continue-sources').disabled = state.busy || $('continue-sources').hidden
  $('new-round').hidden = !$('continue-sources').hidden
  $('new-round').disabled = state.busy || state.scanning
  $('restart-preview').disabled = state.busy || state.scanning
  $('action-batch').disabled = state.busy
  $('retry-failed').disabled = state.busy
  $('to-preview').hidden = !state.selectionReady
  const card = $(stepCards[step - 1])
  if (step !== 2 && $('status').parentElement !== card) card.querySelector('.card-head').after($('status'))
  stepCards.forEach((id, index) => { $(id).hidden = index + 1 !== step })
  updateExplorer()
  $('task-status').textContent = state.taskStatus ? TASK_LABEL[state.taskStatus] ?? state.taskStatus : '空闲'
}

/* ---------------- 授权页：目录 / 类型 / 排除项 ---------------- */

function renderDirs() {
  const selected = state.dirs.length > 0
  $('pick-dir').classList.toggle('btn-primary', !selected)
  $('pick-dir').querySelector('span').textContent = selected ? '继续添加' : '选择文件夹'
  $('folder-zone').querySelector('h3').textContent = selected ? '已选 ' + state.dirs.length + ' 个文件夹' : '选择要整理的文件夹'
  const list = $('dir-list')
  list.replaceChildren()
  for (const path of state.dirs) {
    const item = el('li', 'chip')
    item.append(el('span', undefined, path))
    const remove = el('button', undefined, '✕')
    remove.type = 'button'
    remove.dataset.kind = 'dir'
    remove.dataset.value = path
    remove.title = '移除'
    item.append(remove)
    list.append(item)
  }
}

function renderExclusions() {
  const count = ['dirs', 'keywords', 'extensions'].reduce((sum, key) => sum + state.exclusions[key].length, 0)
  $('exclude-summary').textContent = count ? count + ' 项' : '未添加'
  const host = $('exclude-lists')
  host.replaceChildren()
  const groups = [
    ['dirs', '排除目录'],
    ['keywords', '排除关键词'],
    ['extensions', '排除后缀'],
  ]
  for (const [key, label] of groups) {
    const values = state.exclusions[key]
    if (values.length === 0) continue
    const group = el('div', 'exclude-group')
    group.append(el('strong', undefined, `${label}（${values.length}）`))
    const chips = el('div', 'chips-inline')
    for (const value of values) {
      const pill = el('span', 'pill', value)
      const remove = el('button', undefined, '✕')
      remove.type = 'button'
      remove.dataset.kind = key
      remove.dataset.value = value
      pill.append(remove)
      chips.append(pill)
    }
    group.append(chips)
    host.append(group)
  }
}

function selectedTypes() {
  return [...document.querySelectorAll('#type-row input:checked')].map((input) => input.value)
}

function updateScanButton() {
  $('type-summary').textContent = [...document.querySelectorAll('#type-row input:checked')]
    .map(input => input.parentElement.textContent.trim()).join('、') || '请至少选择一种'
  $('pick-exclude-dir').disabled = !state.dirs.length || state.scanning
  $('scan').disabled = state.dirs.length === 0 || selectedTypes().length === 0 || state.scanning
}

async function pickDirectory(title) {
  const body = await invoke('POST /v1/system/pick-directory', { title })
  if (body.canceled || !body.path) return null
  return body.path
}

async function addDirectory() {
  try {
    const result = await invoke('POST /v1/system/pick-directory', {
      title: '选择要整理的目录', multi: true, listChildren: true,
    })
    if (result.canceled) return setStatus('已取消选择')
    const paths = result.paths ?? (result.path ? [result.path] : [])
    rememberChildren(paths, result.children ?? [])
    const added = appendExcludedDirectories(state.dirs, paths)
    if (added) invalidatePreview()
    renderDirs()
    updateScanButton()
    setStatus('已选择 ' + state.dirs.length + ' 个整理目录')
  } catch (error) {
    setStatus(`选择目录失败：${error.message}`)
  }
}

function addExcludedPaths(paths) {
  const added = appendExcludedDirectories(state.exclusions.dirs, paths)
  if (added) invalidatePreview()
  renderExclusions()
  setStatus(`本次新增 ${added} 个排除目录，已添加 ${state.exclusions.dirs.length} 个排除目录`)
}

function addExclusion(key) {
  const input = key === 'keywords' ? $('exclude-keyword') : $('exclude-ext')
  const value = input.value.trim()
  if (!value) return
  if (!state.exclusions[key].includes(value)) {
    invalidatePreview()
    state.exclusions[key].push(value)
  }
  input.value = ''
  renderExclusions()
}

function removeExclusion(kind, value) {
  invalidatePreview()
  if (kind === 'dir') {
    exclusionChildren.delete(exclusionKey(value))
    state.dirs = state.dirs.filter((item) => item !== value)
    renderDirs()
    updateScanButton()
    return
  }
  const list = state.exclusions[kind]
  if (!Array.isArray(list)) return
  state.exclusions[kind] = list.filter((item) => item !== value)
  if (kind === 'dirs') setStatus(`已添加 ${state.exclusions.dirs.length} 个排除目录`)
  renderExclusions()
}

/* ---------------- 扫描 ---------------- */

function describeScanStatus(status) {
  return { running: '扫描中', paused: '已暂停', cancelling: '取消中', cancelled: '已取消', completed: '扫描完成', failed: '扫描失败' }[status] ?? status
}

function updateProgress(job) {
  const wrap = $('scan-progress')
  const bar = $('scan-progress-bar')
  if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') {
    wrap.hidden = true
    wrap.classList.remove('is-indeterminate')
    bar.style.width = '0%'
    return
  }
  wrap.hidden = false
  if (job.total > 0) {
    wrap.classList.remove('is-indeterminate')
    bar.style.width = `${Math.round((job.processed / job.total) * 100)}%`
  } else {
    wrap.classList.add('is-indeterminate')
  }
}

async function pollScan(taskId) {
  for (;;) {
    const job = await invoke(`GET /v1/tasks/${taskId}/scan`)
    const total = job.total > 0 ? job.total : '?'
    const phase = job.phase === 'classifying' && job.currentPath ? job.currentPath : job.phase
    state.scanJobStatus = job.status
    updateScanControls(job.status)
    setStatus(`${describeScanStatus(job.status)}（${phase}）：${job.processed}/${total} · 匹配 ${job.stats.succeeded} · 跳过 ${job.stats.skipped} · 失败 ${job.stats.failed}` + (job.truncated ? ' · 已达 10 万文件上限，结果被截断' : ''))
    updateProgress(job)
    if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'failed') return job
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
}

/** FR-19：扫描控制按钮——运行中可暂停/取消，暂停后可继续。 */
function updateScanControls(status) {
  const visible = status === 'running' || status === 'paused' || status === 'cancelling'
  $('pause-scan').hidden = !visible
  $('resume-scan').hidden = !visible
  $('cancel-scan').hidden = !visible
  $('pause-scan').disabled = status !== 'running'
  $('resume-scan').disabled = status !== 'paused'
  $('cancel-scan').disabled = status !== 'running' && status !== 'paused'
}

async function pauseScan() {
  if (!state.taskId) return
  try {
    await invoke(`POST /v1/tasks/${state.taskId}/scan/pause`)
    setStatus('已请求暂停（不再发起新的读取）…')
  } catch (error) {
    setStatus(`暂停失败：${error.message}`)
  }
}

async function resumeScan() {
  if (!state.taskId) return
  try {
    await invoke(`POST /v1/tasks/${state.taskId}/scan/resume`)
    setStatus('已请求继续…')
  } catch (error) {
    setStatus(`继续失败：${error.message}`)
  }
}

async function cancelScan() {
  if (!state.taskId) return
  const ok = await askConfirm({
    title: '取消扫描？',
    lines: ['取消后停止后续读取，已生成的建议全部丢弃；原文件保持不变。', '重新整理需要新建任务。'],
    okText: '取消扫描',
  })
  if (!ok) return
  try {
    await invoke(`POST /v1/tasks/${state.taskId}/scan/cancel`)
    setStatus('正在停止（不再发起新的读取）…')
  } catch (error) {
    setStatus(`取消失败：${error.message}`)
  }
}

function clearTaskPreview() {
  state.taskId = null
  state.taskStatus = null
  state.lastExecutionId = null
  state.proposals = []
  state.previewScopeRoots = []
  state.counts = null
  state.executionReadyCount = 0
  state.revertedBatchIds.clear()
  $('conflict-list').replaceChildren()
  $('related-names').replaceChildren()
  state.conflicts = []
  state.relatedNames = []
  state.automaticTargets = new Map()
  state.selectionReady = false
  state.selected.clear()
  $('preview-groups').replaceChildren()
  resetFolderSearch()
  collisionDrafts.clear()
  state.reviewedConflicts.clear()
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close()
  state.hasResult = false
  state.sourceRoot = null
  state.resultItems = []
  state.resultTree = state.resultFolder = null
  $('result-category-list').replaceChildren()
  $('result-crumbs').replaceChildren()
  $('source-tabs').replaceChildren()
  $('result-items').replaceChildren()
  $('retry-failed').onclick = null
  state.visibleItems = []
  $('category-list').replaceChildren()
  showStep(1)
}

function newRound() {
  if (state.busy || state.scanning) return
  clearTaskPreview()
  exclusionChildren.clear()
  state.dirs = []
  $('scan-options').open = false
  $('one-off').open = false
  for (const input of document.querySelectorAll('#type-row input')) input.checked = true
  state.exclusions = { dirs: [], keywords: [], extensions: [] }
  $('exclude-keyword').value = ''
  $('exclude-ext').value = ''
  renderDirs()
  renderExclusions()
  updateScanButton()
  setStatus('请选择本轮目录。上轮整理可在「记录」中查看。')
  $('pick-dir').focus()
}

function invalidatePreview() {
  if (state.step === 1 && state.taskId) {
    clearTaskPreview()
    setStatus('整理范围已更新，请重新扫描。')
  }
}

async function startScan() {
  if (state.scanning || state.busy) return
  clearTaskPreview()
  state.scanning = true
  state.taskStatus = 'scanning'
  $('scan-progress').hidden = true
  showStep(2)
  state.scanJobStatus = null
  updateScanButton()
  $('pause-scan').hidden = true
  $('resume-scan').hidden = true
  $('cancel-scan').hidden = true
  setStatus('正在创建任务…')
  try {
    const task = await invoke('POST /v1/tasks', {
      rangeRoots: state.dirs,
      includeTypes: selectedTypes(),
      exclusions: state.exclusions,
    })
    state.taskId = task.id
    state.lastExecutionId = null
    state.selectionReady = false
    setStatus('任务已创建，正在启动扫描…')
    await invoke(`POST /v1/tasks/${task.id}/scan`)
    const job = await pollScan(task.id)
    if (job.status !== 'completed') {
      const cancelled = job.status === 'cancelled'
      setStatus(cancelled ? '扫描已取消：已生成的建议全部丢弃（原文件未改动）' : `扫描结束：${describeScanStatus(job.status)}`)

      return
    }
    await loadPreview(task.id)
    setStatus('')
    void notifyUser('扫描完成', `${job.stats.succeeded} 个文件，${state.counts?.pending ?? 0} 条建议待确认`)
    showStep(3)
  } catch (error) {
    setStatus(`失败：${error.message}`)
  } finally {
    state.scanning = false
    state.scanJobStatus = null
    if (!state.selectionReady) clearTaskPreview()
    updateScanControls(null)
    updateScanButton()
    updateStepbar()
  }
}

/* ---------------- 预览 ---------------- */

function pendingIds() {
  return state.proposals.filter((item) => item.status === 'pending').map((item) => item.id)
}

function pendingSelection(items = state.visibleItems) {
  const tiers = { high: 0, medium: 0, low: 0, reviewed: 0 }
  const ids = []
  let pending = 0
  let selectedLow = 0
  for (const item of items) {
    if (item.status !== 'pending') continue
    pending += 1
    const tier = isManuallyReviewed(item) ? 'reviewed' : item.confidenceTier
    tiers[tier] += 1
    if (state.selected.has(item.id)) {
      ids.push(item.id)
      if (tier === 'low') selectedLow += 1
    }
  }
  return { pending, tiers, ids, selectedLow }
}

function confirmedIds() {
  return state.visibleItems.filter((item) => item.status === 'confirmed').map((item) => item.id)
}

function retargetItems(items) {
  return items.filter((item) => !item.attempted && state.selected.has(item.id) && ['pending', 'confirmed'].includes(item.status))
}

function selectedConfirmed() {
  const confirmed = new Set(confirmedIds())
  return [...state.selected].filter((id) => confirmed.has(id))
}

function updatePreviewToolbar() {
  updateStepbar()
  const { pending, ids } = pendingSelection()
  const confirmedOnly = state.filter === 'confirmed'
  const checkedConfirmed = selectedConfirmed().length
  const selectAll = $('select-all-pending')
  selectAll.title = confirmedOnly ? '全选当前列表的已确认项' : '全选当前列表的待确认项'
  selectAll.setAttribute('aria-label', selectAll.title)
  selectAll.disabled = state.busy || (confirmedOnly ? checkedConfirmed === state.visibleItems.filter((item) => !item.attempted).length : ids.length === pending)
  $('clear-preview-selection').disabled = !state.visibleItems.some((item) => state.selected.has(item.id)) || state.busy
  $('confirm-selected').disabled = ids.length === 0 || state.busy
  $('exclude-selected').disabled = !state.visibleItems.some((item) => state.selected.has(item.id)) || state.busy
  $('unconfirm-selected').disabled = !checkedConfirmed || state.busy || state.taskStatus !== 'ready'
  const multi = state.previewScopeRoots.length > 1
  const selected = multi ? pendingSelection(state.proposals).ids.length : ids.length
  $('confirm-across').hidden = !multi || selected === ids.length
  $('confirm-across').textContent = '跨目录确认勾选项（' + selected + '）'
  $('confirm-across').disabled = state.busy || state.taskStatus !== 'ready'
  $('confirm-selected').disabled ||= state.taskStatus !== 'ready'
  $('retarget-selected').disabled = !retargetItems(state.proposals).length || state.busy || state.taskStatus !== 'ready'
  const plan = executionPlan()
  const across = $('execute-sources')
  const ready = multi ? readySources() : []
  across.hidden = !ready.length || Boolean(state.category) || (ready.length === 1 && ready[0][0] === state.sourceRoot)
  across.disabled = state.busy || state.taskStatus !== 'ready'
  across.textContent = '执行完整来源（' + ready.length + ' 个来源）'
  $('execute-confirmed').textContent = (plan.scope === 'all' ? '执行全部已确认项' : '执行已确认文件') + '（' + plan.items.length + ' 个文件）'
  let blocked = ''
  if (state.busy) blocked = '正在处理，请等待当前操作完成。'
  else if (state.taskStatus !== 'ready') blocked = '当前任务状态不允许执行。'
  else if (plan.items.some(p => p.requiresRescan)) {
    blocked = '旧任务缺少文件校验信息。请返回「授权」，核对目录与排除项后重新扫描。'
  }
  else if (state.category === 'excluded') blocked = '已排除文件保留在原位置，不参与执行。'
  else if (!plan.items.length) blocked = plan.scope === 'all' ? '请勾选要整理的文件，再点击「确认所选」。'
    : '请确认要移动的文件，并处理目标目录中的同名冲突。'
  $('execute-confirmed').disabled = blocked !== ''
  $('execute-confirmed').title = blocked
  $('delete-preview-task').hidden = state.taskStatus !== 'ready' || state.hasExecutionHistory || state.proposals.some((item) => item.attempted)
  $('delete-preview-task').disabled = state.busy
  $('restart-preview').disabled = state.busy || state.scanning
  const canRevert =
    !state.busy &&
    state.lastExecutionId !== null &&
    canUndoTask(state.taskStatus)
  $('revert-all').disabled = !canRevert
  $('revert-recoverable').disabled = !canRevert
  $('review-names').disabled = state.busy
  $('review-conflicts').disabled = state.busy
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function tierBadge(tier) {
  const badge = el('span', `tier ${tier}`, TIER_LABEL[tier] ?? tier)
  return badge
}

let inspectedId = null
let drawerTimer

function explainTier(evidence, leaf, reason) {
  const clue = evidence.fileNameClue
  switch (evidence.code) {
    case 'nameAndBody':
      return `文件名中的「${clue || leaf}」和正文都支持「${leaf}」，两者用途一致。`
    case 'modelPurpose':
      return '本地模型根据正文建议归入「' + leaf + '」。未发现明确冲突，按模型建议评为依据一般。'
    case 'limitedBody':
      if (evidence.source === 'fileName') {
        return `文件名中的「${clue || leaf}」指向「${leaf}」。正文可读，未发现其他明确用途，但缺少独立佐证。`
      }
      return `正文支持「${leaf}」。要评为依据充分，文件名和正文还需分别指向同一个预设分类。`
    case 'conflict': {
      const supported = evidence.ruleReason.match(/正文用途指向「([^」]+)」/)?.[1]
      const candidate = reason.match(/^建议小类为「([^」]+)」/)?.[1]
      const suggestion = candidate ? `建议小类「${candidate}」` : '系统最初的分类建议'
      return supported
        ? `正文中的线索指向「${supported}」，与${suggestion}不一致。请核对原文后再决定是否归入「${supported}」。`
        : evidence.ruleReason
    }
    case 'unsupported':
      return leaf === '未归类' ? '现有信息不足以判断文件用途，请打开文件核对。'
        : `没有找到足以说明这份文件属于「${leaf}」的原文。请核对文件内容，必要时点击「改目标」。`
    case 'unreadable': return '未能读取有效正文，无法核对文件用途。请打开文件查看。'
    case 'template': return '发现了待填写的栏目或填写说明，尚未找到实际结果。请确认它是否为空白模板。'
    case 'referenceOnly': return '正文主要列出其他文件。条目里的名称、分类和说明无法证明这份清单自身的用途。'
    case 'typeFallback': return `根据文件类型归入「${leaf}」，未分析文件内容。`
    case 'targetInvalid': return '建议目录未通过路径检查，请点击「改目标」选择可用目录。'
    default: return evidence.ruleReason
  }
}

function explainDirectory(reason, destination, leaf, source) {
  if (reason.includes('目标目录由用户指定')) return '当前目录由你指定。分类依据来自修改前的扫描结果。'
  if (leaf === '未归类') return '暂时保留在「未归类」。可以点击「改目标」选择更合适的目录。'
  const parts = destination.split(' › ')
  const parent = parts.at(-2)
  const notes = []
  if (reason.includes('已回退规则')) notes.push('本地模型未能给出可用结果，本次采用本地规则。')
  else if (reason.includes('模型建议')) notes.push(`本地模型建议按「${leaf}」整理。`)
  else if (source === 'fileName') notes.push(`根据文件名建议归入「${leaf}」。`)
  if (reason.includes('按用途映射大类') && parent) notes.push(`在预设分类中，「${leaf}」属于「${parent}」。`)
  else if (/沿用你此前|历史大类|复用本目录/.test(reason)) notes.push('目录位置参考了你之前确认的分类。')
  else if (reason.includes('沿用本批次')) notes.push('同批次的同类文件使用相同的大类。')
  else if (reason.includes('本地模型归纳') && parent) notes.push(`本地模型将这类文件归入「${parent}」。`)
  if (reason.includes('相近的小类已合并')) notes.push('相近的用途已合并到同一目录。')
  return notes.join('')
}

function renderDrawerEvidence(body, proposal) {
  const [origin, destination] = movementDirectories(proposal.fromPath, proposal.targetPath, state.previewScopeRoots)
  const leaf = destination.split(' › ').at(-1)
  const reason = proposal.reason || ''
  const evidence = proposal.confidenceEvidence
  const summary = el('section', 'drawer-summary')
  const status = proposal.attempted ? '已有执行结果' : STATUS_LABEL[proposal.status] ?? proposal.status
  summary.append(tierBadge(isManuallyReviewed(proposal) ? 'reviewed' : proposal.confidenceTier), el('span', 'source-note', status),
    el('strong', undefined, destination), el('div', 'source-note', '原目录　' + origin))
  body.append(summary)

  function section(title, text) {
    const block = el('section')
    block.append(el('h4', undefined, title), el('p', undefined, text))
    body.append(block)
    return block
  }
  function details(title, lines) {
    const block = el('details')
    block.open = true
    block.append(el('summary', undefined, title))
    for (const line of lines) block.append(el('p', undefined, line))
    body.append(block)
  }
  if (evidence && evidence.code !== 'legacy') {
    const manual = reason.includes('目标目录由用户指定')
    if (!manual) section('为什么是' + TIER_LABEL[proposal.confidenceTier] + '？', explainTier(evidence, leaf, reason))
    const directory = explainDirectory(reason, destination, leaf, evidence.source)
    if (directory) section('目录是怎么选的？', directory)
    if (!manual && evidence.suggestedDirectory && proposal.confidenceTier === 'low') {
      const suggestion = section('模型候选目录（尚未采纳）', evidence.suggestedDirectory)
      if (!proposal.attempted && proposal.status !== 'excluded' && state.taskStatus === 'ready') {
        const adopt = el('button', 'btn btn-sm', '将此目录用于预览')
        const feedback = el('div', 'hint')
        feedback.setAttribute('role', 'status')
        adopt.onclick = async () => {
          if (state.busy || proposal.taskId !== state.taskId) return
          adopt.disabled = true
          const result = await patchProposals([{ op: 'setTarget', proposalIds: [proposal.id],
            targetPath: evidence.suggestedDirectory }])
          if (result?.applied) closeDrawer()
          else {
            adopt.disabled = false
            feedback.textContent = $('status').textContent
          }
        }
        suggestion.append(adopt, feedback)
      }
    }
    const excerpts = evidence.excerpts.filter(item => item.text && evidence.snapshot.slice(item.start, item.end) === item.text)
    if (excerpts.length) {
      const quotes = el('section')
      quotes.append(el('h4', undefined, '正文依据'))
      for (const item of excerpts) {
        quotes.append(el('div', 'source-note', item.label), el('blockquote', undefined, item.text))
      }
      body.append(quotes)
    }
    if (evidence.modelReason) section('模型解释', evidence.modelReason)
    const sources = { body: '正文', fileName: '文件名', fileType: '文件类型', modelReason: '模型建议', history: '历史记录' }
    const source = sources[evidence.source] || '未核验'
    const notes = [`证据来源　${source}`, evidence.ruleReason, reason.replace('文件名指向「未归类」；', '')]
    details('正文片段', [proposal.snippet || evidence.snapshot || '未提取到正文片段。'])
    details('判定记录', notes.filter(Boolean))
  } else {
    details('正文片段', [proposal.snippet || '这条旧记录没有保存正文片段。'])
    details('判定记录', [reason || '这条旧记录没有保存分类说明。', '旧记录的正文依据未经核验。'])
  }
  details('完整路径', ['原路径　' + proposal.fromPath, '目标路径　' + proposal.targetPath])
}

function openDrawer(proposal, row) {
  clearTimeout(drawerTimer)
  document.querySelector('.proposal.is-inspected')?.classList.remove('is-inspected')
  inspectedId = proposal.id
  row.classList.add('is-inspected')
  $('drawer-title').textContent = proposal.fromPath.split(/[\\/]/).pop()
  const body = $('drawer-body')
  body.replaceChildren()
  renderDrawerEvidence(body, proposal)

  const actions = $('drawer-actions')
  actions.replaceChildren()
  const openFile = el('button', 'btn btn-primary', '打开文件')
  openFile.type = 'button'
  const openStatus = el('div', 'hint')
  openStatus.setAttribute('role', 'status')
  openFile.addEventListener('click', async () => {
    openFile.disabled = true
    openStatus.textContent = ''
    try {
      await invoke(`POST /v1/tasks/${proposal.taskId}/proposals/${proposal.id}/open`)
    } catch (error) {
      openStatus.textContent = error.message
    } finally {
      openFile.disabled = false
    }
  })
  body.prepend(openStatus)
  const rename = el('button', 'btn btn-sm', '重命名…')
  rename.type = 'button'
  rename.disabled = proposal.attempted || proposal.status === 'excluded' || state.taskStatus !== 'ready'
  const renameForm = el('form', 'drawer-rename')
  const label = el('label', 'kv')
  label.append(el('em', undefined, '新文件名（保留扩展名）'))
  const nameInput = el('input')
  const targetName = proposal.targetPath.split(/[\\/]/).at(-1)
  const suffixStart = targetName.lastIndexOf('.')
  nameInput.value = suffixStart > 0 ? targetName.slice(0, suffixStart) : targetName
  nameInput.required = true
  nameInput.maxLength = 255
  label.append(nameInput)
  const applyName = el('button', 'btn btn-sm btn-primary', '保存建议')
  applyName.type = 'submit'
  const renameStatus = el('div', 'hint')
  renameStatus.setAttribute('role', 'status')
  renameForm.append(label, applyName, renameStatus)
  renameForm.hidden = true
  rename.addEventListener('click', () => {
    renameForm.hidden = !renameForm.hidden
    if (!renameForm.hidden) {
      nameInput.focus()
      nameInput.select()
    }
  })
  renameForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    applyName.disabled = true
    try {
      const result = await patchProposals([{ op: 'renameFile', proposalIds: [proposal.id], fileStem: nameInput.value }])
      if (result?.applied) closeDrawer()
      else renameStatus.textContent = result?.rejected?.[0]?.message ?? '没有修改文件名建议'
    } finally {
      applyName.disabled = false
    }
  })
  body.prepend(renameForm)
  const retarget = el('button', 'btn btn-sm btn-primary', '改目标…')
  retarget.type = 'button'
  retarget.disabled = proposal.attempted || proposal.status === 'excluded' || state.taskStatus !== 'ready'
  retarget.addEventListener('click', () => {
    void retargetProposal(proposal)
  })
  const exclude = el('button', 'btn btn-sm btn-danger', '排除此文件')
  exclude.type = 'button'
  exclude.disabled = rename.disabled
  exclude.addEventListener('click', async () => {
    await patchProposals([{ op: 'exclude', proposalIds: [proposal.id] }])
    closeDrawer()
  })
  actions.append(openFile, rename, retarget, exclude)

  const drawer = $('drawer')
  drawer.hidden = false
  body.scrollTop = 0
  drawer.classList.add('is-open')
}

function closeDrawer() {
  const drawer = $('drawer')
  inspectedId = null
  document.querySelector('.proposal.is-inspected')?.classList.remove('is-inspected')
  clearTimeout(drawerTimer)
  drawer.classList.remove('is-open')
  drawerTimer = setTimeout(() => {
    drawer.hidden = true
  }, 160)
}

function renderProposalRow(proposal, onSelectionChange = () => {}) {
  const row = el('div', 'proposal preview-columns')
  row.dataset.id = proposal.id
  row.classList.toggle('is-inspected', inspectedId === proposal.id)

  const check = document.createElement('input')
  check.type = 'checkbox'
  check.checked = state.selected.has(proposal.id)
  check.disabled = proposal.attempted || proposal.status === 'conflict' || proposal.status === 'excluded'
  check.addEventListener('click', (event) => event.stopPropagation())
  check.addEventListener('change', () => {
    if (check.checked) state.selected.add(proposal.id)
    else state.selected.delete(proposal.id)
    onSelectionChange()
    updatePreviewToolbar()
  })

  const body = el('div')
  body.append(movementLine(proposal.fromPath, proposal.targetPath, state.previewScopeRoots))
  const status = el('span', 'tag tag-' + proposal.status, proposal.attempted ? '已执行' : STATUS_LABEL[proposal.status] ?? proposal.status)
  if (state.folderTerms.length) body.append(evidenceLine(proposal, state.folderTerms))
  else if (proposal.reason) body.title = proposal.reason
  const suggested = state.suggestNamesFromContent && suggestedStem(proposal, state.automaticTargets.get(proposal.id))
  if (suggested && state.taskStatus === 'ready') {
    body.append(el('div', 'path-line', '正文建议名 · ' + suggested + (proposal.fileName.match(/\.[^.]+$/)?.[0] ?? '')))
  }

  const actions = el('div', 'row-actions')
  if (!proposal.attempted && proposal.status !== 'excluded' && state.taskStatus === 'ready') {
    const retarget = el('button', 'btn btn-sm btn-primary', '改目标…')
    retarget.type = 'button'
    retarget.addEventListener('click', (event) => {
      event.stopPropagation()
      void retargetProposal(proposal)
    })
    actions.append(retarget)
  }
  if (!proposal.attempted && proposal.status === 'excluded' && state.taskStatus === 'ready') {
    const restore = el('button', 'btn btn-sm btn-soft', '恢复')
    restore.type = 'button'
    restore.title = '恢复到原分类，重新等待确认'
    restore.onclick = async event => {
      event.stopPropagation()
      if (state.busy) return
      restore.disabled = state.busy = true
      updatePreviewToolbar()
      try {
        const result = await patchProposals([{ op:'restore', proposalIds:[proposal.id] }])
        if (result?.applied) {
          const restored = state.proposals.find(item => item.id === proposal.id)
          const note = restored?.status === 'conflict' ? '请处理同名冲突' : '请重新确认'
          setStatus('已恢复到「' + targetDirectory(proposal.targetPath) + '」，' + note + '。')
        }
      } finally {
        restore.disabled = state.busy = false
        updatePreviewToolbar()
      }
    }
    actions.append(restore)
  }
  const detail = el('button', 'btn btn-sm', '依据')
  detail.type = 'button'
  detail.addEventListener('click', (event) => {
    event.stopPropagation()
    openDrawer(proposal, row)
  })
  actions.append(detail)

  row.append(check, tierBadge(isManuallyReviewed(proposal) ? 'reviewed' : proposal.confidenceTier), body, status, actions)
  row.addEventListener('click', () => openDrawer(proposal, row))
  return row
}

function syncPreviewSelection(container) {
  for (const check of container.querySelectorAll('.proposal > input[type="checkbox"]')) {
    check.checked = state.selected.has(check.parentElement.dataset.id)
  }
  for (const check of container.querySelectorAll('.group-title > input[type="checkbox"]')) {
    previewGroupSelections.get(check)?.()
  }
}

function setPreviewSelection(all) {
  if (state.busy) return
  for (const item of state.visibleItems) {
    if (!all) state.selected.delete(item.id)
    else if (!item.attempted && item.status === (state.filter === 'confirmed' ? 'confirmed' : 'pending')) state.selected.add(item.id)
  }
  syncPreviewSelection($('preview-groups'))
  updatePreviewToolbar()
}

function renderPreviewGroup(entry, onSelectionChange = () => {}) {
  const { key, path, label, items, pendingItems, children, count } = entry
  const group = el('div', 'preview-group')
  group.dataset.groupKey = key
  const title = el('div', 'group-title')
  const toggle = el('button', 'group-toggle')
  toggle.type = 'button'
  toggle.title = path
  const caret = el('span')
  caret.setAttribute('aria-hidden', 'true')
  const groupCheck = document.createElement('input')
  groupCheck.type = 'checkbox'
  groupCheck.setAttribute('aria-label', `全选 ${label} 中待确认的文件`)
  groupCheck.disabled = pendingItems.length === 0
  const updateGroupCheck = () => {
    const selectedCount = pendingItems.filter((item) => state.selected.has(item.id)).length
    groupCheck.checked = pendingItems.length > 0 && selectedCount === pendingItems.length
    groupCheck.indeterminate = selectedCount > 0 && selectedCount < pendingItems.length
  }
  previewGroupSelections.set(groupCheck, updateGroupCheck)
  const syncSelection = () => {
    updateGroupCheck()
    onSelectionChange()
  }

  const body = el('div', 'group-content')
  const renderBody = () => {
    const collapsed = state.previewGroupsCollapsed !== state.previewGroupOverrides.has(key)
    caret.textContent = collapsed ? '▸' : '▾'
    toggle.setAttribute('aria-expanded', String(!collapsed))
    body.hidden = collapsed
    if (collapsed) {
      body.replaceChildren()
      return
    }
    const fragment = document.createDocumentFragment()
    if (items.length) fragment.append(movementHeader(true))
    for (const item of items.sort((a, b) => a.fileName.localeCompare(b.fileName))) {
      fragment.append(renderProposalRow(item, syncSelection))
    }
    for (const child of [...children.values()].sort((a, b) => a.label.localeCompare(b.label))) {
      fragment.append(renderPreviewGroup(child, syncSelection))
    }
    body.replaceChildren(fragment)
  }
  groupCheck.addEventListener('change', () => {
    for (const item of pendingItems) {
      if (groupCheck.checked) state.selected.add(item.id)
      else state.selected.delete(item.id)
    }
    syncSelection()
    syncPreviewSelection(body)
    updatePreviewToolbar()
  })
  toggle.addEventListener('click', () => {
    if (state.previewGroupOverrides.has(key)) state.previewGroupOverrides.delete(key)
    else state.previewGroupOverrides.add(key)
    renderBody()
  })
  toggle.append(caret, el('b', undefined, label), el('span', undefined, `${count} 条`))
  const enter = el('button', 'btn btn-sm folder-link', '进入目录')
  enter.onclick = () => enterFolder(entry)
  title.append(toggle, enter, groupCheck)
  group.append(title, body)
  updateGroupCheck()
  renderBody()
  return group
}

function setPreviewGroupsCollapsed(collapsed) {
  const host = $('preview-groups')
  const groups = [...host.querySelectorAll(':scope > .preview-group')]
  const anchor = groups.find((group) => group.getBoundingClientRect().bottom > 0)
  const offset = anchor?.getBoundingClientRect().top
  state.previewGroupsCollapsed = collapsed
  state.previewGroupOverrides.clear()
  renderPreview()
  if (anchor && offset < 0) {
    const replacement = [...host.children].find((group) => group.dataset.groupKey === anchor.dataset.groupKey)
    if (replacement) {
      const bounds = replacement.getBoundingClientRect()
      window.scrollBy(0, bounds.top - Math.max(offset, 1 - bounds.height))
    }
  }
}

// 按原文件所属的最深授权根分区，改目标不会让文件切换来源标签。
function sourceBuckets(items) {
  const roots = state.previewScopeRoots
  const normalize = (path) => previewPathKey(path.replaceAll('\\', '/').replace(/\/+$/, '') + '/')
  const sorted = roots.map((root) => ({ root, prefix: normalize(root) }))
    .sort((a, b) => b.prefix.length - a.prefix.length)
  const buckets = new Map(roots.map((root) => [root, []]))
  for (const item of items) {
    const path = normalize(item.fromPath)
    const root = sorted.find(({ prefix }) => path.startsWith(prefix))?.root ?? '其他来源'
    if (!buckets.has(root)) buckets.set(root, [])
    buckets.get(root).push(item)
  }
  return buckets
}

function sourceSummary(items) {
  if (state.previewScopeRoots.length < 2) return []
  const lines = []
  for (const [root, group] of sourceBuckets(items)) {
    if (!group.length) continue
    const confirmed = group.filter((item) => item.status === 'confirmed').length
    const pending = group.filter((item) => item.status === 'pending').length
    lines.push(root + ' · 已确认 ' + confirmed + ' · 待确认 ' + pending)
  }
  return lines
}

// 按来源与实际目标目录检查冲突，搜索和筛选不能缩小检查范围。
function executionPlan() {
  const source = state.previewScopeRoots.length === 1 ? state.previewScopeRoots[0] : state.sourceRoot
  const items = reviewItems().filter(item => !item.attempted && item.status !== 'excluded')
  const confirmed = items.filter(item => item.status === 'confirmed')
  if (!state.category && state.previewScopeRoots.length === 1 && !state.conflicts.some(row => !row.resolved)) {
    return { scope:'all', items:confirmed }
  }
  let folder = state.categoryTree
  for (const key of state.folderTrail) folder = folder?.children.get(key)
  const included = state.category ? new Set(folder ? previewFolderItems(folder, [], false) : []) : null
  const directory = item => previewPathKey(targetDirectory(item.targetPath).replaceAll('\\', '/'))
  const blocked = new Set(items.filter(item => item.status === 'conflict').map(directory))
  return { scope:'categories', sourceRoots:[source],
    items:confirmed.filter(item => (!included || included.has(item)) && !blocked.has(directory(item))) }
}

function readySources() {
  return [...sourceBuckets(state.proposals)].filter(([root, items]) =>
    state.previewScopeRoots.includes(root) &&
    items.some((item) => !item.attempted && item.status === 'confirmed') &&
    items.every((item) => item.attempted || item.status === 'excluded' || item.status === 'confirmed'))
}

function continueSources() {
  if ($('continue-sources').disabled) return
  const remaining = item => !item.attempted && item.status !== 'excluded'
  let folder = state.categoryTree
  for (const key of state.folderTrail) folder = folder?.children.get(key)
  let current = previewFolderItems(folder, reviewItems(), false)
  if (!current.some(remaining)) {
    resetFolderSearch()
    state.category = null
    if (!reviewItems().some(remaining)) {
      state.sourceRoot = [...sourceBuckets(state.proposals)].find(([, items]) => items.some(remaining))?.[0]
    }
    current = reviewItems()
  }
  $('folder-query').value = ''
  state.filter = current.some(item => remaining(item) && item.status === 'pending') ? 'pending' : 'all'
  renderPreview()
  showStep(3)
}

function sourceItems() {
  const roots = state.previewScopeRoots
  if (roots.length < 2) return state.proposals
  const buckets = sourceBuckets(state.proposals)
  if (!buckets.has(state.sourceRoot)) state.sourceRoot = roots[0]
  const tabs = $('source-tabs')
  const offset = tabs.scrollLeft
  tabs.replaceChildren()
  const leaf = (root) => root.replaceAll('\\', '/').split('/').filter(Boolean).pop() || root
  for (const [root, items] of buckets) {
    const label = roots.some((other) => other !== root && leaf(other) === leaf(root)) ? root : leaf(root)
    const remaining = items.filter((item) => !item.attempted && item.status !== 'excluded')
    const confirmed = remaining.filter((item) => item.status === 'confirmed').length
    const progress = remaining.length ? '已确认 ' + confirmed + '/' + remaining.length
      : items.some((item) => item.attempted) ? '已执行' : '无待处理文件'
    const tab = el('button', 'view-tab', label + ' · ' + progress)
    tab.type = 'button'
    tab.title = root
    tab.classList.toggle('is-active', root === state.sourceRoot)
    tab.setAttribute('aria-pressed', String(root === state.sourceRoot))
    tab.onclick = () => {
      resetFolderSearch()
      state.sourceRoot = root
      state.filter = 'all'
      state.category = null
      state.previewGroupOverrides.clear()
      renderPreview()
      tabs.querySelector('.is-active').focus({ preventScroll: true })
    }
    tabs.append(tab)
  }
  tabs.scrollLeft = offset
  return buckets.get(state.sourceRoot)
}

function renderPreview() {
  state.automaticTargets = new Map(state.conflicts.filter(row => row.resolved && row.strategy === 'keepBoth' &&
    !state.reviewedConflicts.has(row.id)).map(row => [row.proposalId, row.targetPath]))
  const counts = state.counts ?? { total: 0, pending: 0, confirmed: 0, excluded: 0, conflict: 0, needReview: 0 }
  $('preview-summary').textContent = `共 ${counts.total} 条 · 已确认 ${counts.confirmed} · 已排除 ${counts.excluded}`
  if (state.previewScopeRoots.length > 1) $('preview-summary').append('。可先执行已确认的文件，其余文件保留进度。')
  if (!counts.total) {
    $('preview-summary').textContent = '本次没有可整理的文件，可以重新选择目录。'
  }
  const scoped = sourceItems()
  const categories = collectPreviewGroups(scoped, state.previewScopeRoots)
  if (!categories.has(state.category)) state.category = null
  const unclassified = state.category === 'unclassified'
  const excluded = state.category === 'excluded'
  if (excluded || (state.filter === 'review' && !unclassified) || (state.filter === 'reviewed' && unclassified)) state.filter = 'all'
  const filter = state.filter ?? 'all'
  for (const chip of document.querySelectorAll('#preview-card .count-chip')) {
    chip.hidden = excluded || (chip.dataset.filter === 'review' && !unclassified) ||
      (chip.dataset.filter === 'reviewed' && unclassified)
    chip.classList.toggle('active', (chip.dataset.filter ?? 'all') === filter)
  }
  const terms = searchTerms($('folder-query').value)
  state.folderTerms = terms
  const ranked = rankedFiles(scoped, terms)
  const visible = ranked.filter(item => matchesPreviewFilter(item, filter))
  const groups = filter === 'all' && !terms.length ? categories : collectPreviewGroups(visible, state.previewScopeRoots)
  renderLocation(categories)
  state.categoryTree = categories.get(state.category)
  let active = groups.get(state.category)
  let folder = state.categoryTree
  for (const key of state.folderTrail) {
    folder = folder.children.get(key)
    active = active?.children.get(key)
  }
  // 在应用状态筛选前统计当前目录，保留其他筛选项的数量。
  const items = previewFolderItems(folder, ranked, terms.length > 0)
  for (const status of ['pending', 'confirmed', 'conflict', 'review', 'reviewed']) {
    $('count-' + status).textContent = String(items.filter(item => matchesPreviewFilter(item, status)).length)
  }
  state.visibleItems = folder ? items.filter(item => matchesPreviewFilter(item, filter)) : visible
  if (filter !== 'all') {
    const label = { pending: '待确认', confirmed: '已确认', conflict: '冲突', review: '需复核', reviewed: '已复核' }[filter] ?? filter
    $('preview-summary').textContent += ` · 筛选：${label} ${state.visibleItems.length} 条`
  }
  renderCategories(categories, groups, visible.length)
  const host = $('preview-groups')
  host.replaceChildren()
  const nested = !terms.length && Boolean(active?.children.size)
  $('collapse-preview-groups').hidden = !nested
  $('expand-preview-groups').hidden = !nested
  const rows = document.createDocumentFragment()
  const files = terms.length ? state.visibleItems : active?.items ?? state.visibleItems
  const more = el('button', 'btn btn-sm')
  let shown = 0
  function appendPage() {
    const page = document.createDocumentFragment()
    for (const item of files.slice(shown, shown + 300)) page.append(renderProposalRow(item))
    shown += page.childElementCount
    more.before(page)
    more.hidden = shown >= files.length
    more.textContent = '继续显示文件（已显示 ' + shown + ' / ' + files.length + '，勾选范围包含全部匹配项）'
  }
  if (files.length) rows.append(movementHeader(true))
  rows.append(more)
  more.onclick = appendPage
  appendPage()
  if (nested) {
    for (const child of active.children.values()) rows.append(renderPreviewGroup(child))
  }
  if (!state.visibleItems.length) rows.append(el('div', 'empty', '当前列表没有文件。'))
  host.append(rows)
  if (terms.length) $('preview-summary').append(' · 本目录匹配 ' + state.visibleItems.length + ' 个文件')
  renderReviews(scoped)
  updatePreviewToolbar()
}

function renderCategories(categories, groups, total) {
  const list = $('category-list')
  const scroll = $('categories').scrollTop
  list.replaceChildren()
  function select(node, path) {
    resetFolderSearch()
    state.category = path[0] ?? null
    state.folderTrail = path.slice(1)
    state.previewGroupsCollapsed = false
    state.previewGroupOverrides.clear()
    renderPreview()
    window.scrollTo(0, 0)
    list.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true })
  }
  const all = el('button', 'category')
  all.type = 'button'
  all.setAttribute('aria-pressed', String(!state.category))
  all.append(el('span', '', '全部文件'), el('small', '', String(total)))
  all.onclick = () => select(null, [])
  list.append(all)
  const rank = group => group.key === 'excluded' ? 2 : group.key === 'unclassified' ? 0 : 1
  const sorted = [...categories.values()].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label, 'zh-CN'))
  renderFolderTree(list, sorted, [state.category, ...state.folderTrail], (node, path) => {
    if (node.key === 'excluded') return node.count
    let group = groups.get(path[0])
    for (const key of path.slice(1)) group = group?.children.get(key)
    return group?.count ?? 0
  }, select)
  $('categories').scrollTop = scroll
}

async function resolveConflict(conflictId, strategy) {
  try {
    await invoke(`POST /v1/tasks/${state.taskId}/conflicts/${conflictId}`, { strategy })
    await loadPreview(state.taskId)
    setStatus(`冲突已处理：${{ skipFile: '跳过', keepBoth: '保留两份' }[strategy] ?? strategy}`)
  } catch (error) {
    setStatus(`处理冲突失败：${error.message}`)
  }
}

async function loadPreview(taskId) {
  // 先检测同名冲突：目标目录已有同名文件时，冲突清单必须出现在预览页（FR-08、BR-02）。
  // 检测失败不阻塞预览；执行前服务端仍会阻断未决冲突。
  try {
    await invoke(`POST /v1/tasks/${taskId}/conflicts`, {})
  } catch {
    // 任务执行中（E_TASK_BUSY）等情况忽略
  }
  const page = await invoke(`GET /v1/tasks/${taskId}/proposals`, { limit: 1000 })
  const conflicts = await invoke(`GET /v1/tasks/${taskId}/conflicts`)
  const task = await invoke(`GET /v1/tasks/${taskId}`)
  // 按置信度排序的首屏可能完全不含后一个目录，跨目录操作必须覆盖所有页。
  while (page.nextCursor) {
    const next = await invoke(`GET /v1/tasks/${taskId}/proposals`, { limit: 1000, cursor: page.nextCursor })
    page.items.push(...next.items)
    page.nextCursor = next.nextCursor
  }
  if (taskId !== state.taskId) return
  state.proposals = page.items
  state.counts = page.counts
  state.executionReadyCount = page.executionReadyCount ?? 0
  state.conflicts = conflicts.items
  state.taskStatus = task.status
  state.hasExecutionHistory = task.hasExecutionHistory
  state.previewScopeRoots = task.rangeRoots.map((scope) => scope.path)

  if (!state.selectionReady) {
    state.category = null
    state.filter = 'all'
    state.previewGroupsCollapsed = false
    state.previewGroupOverrides.clear()
    state.selected = new Set(page.items.filter(globalThis.isSelectedByDefault).map((item) => item.id))
    state.selectionReady = true
  } else {
    const pending = new Set(pendingIds())
    state.selected = new Set([...state.selected].filter((id) => pending.has(id)))
  }
  renderPreview()
  updateStepbar()
}

async function patchProposals(operations) {
  if (operations.length === 0) return
  try {
    const result = await invoke(`PATCH /v1/tasks/${state.taskId}/proposals`, { operations })
    if (result.rejected?.length) {
      setStatus(`部分被拒：${result.rejected.map((item) => `${item.code} ${item.message}`).join('；')}`)
    } else {
      setStatus(`已应用 ${result.applied} 条修改`)
    }
    await loadPreview(state.taskId)
    return result
  } catch (error) {
    setStatus(`操作失败：${error.message}`)
    if (!$('related-tools').hidden) $('collision-status').textContent = error.message
  }
}

async function confirmSelected(across = false) {
  if (state.busy) return
  const items = across ? state.proposals : state.visibleItems
  const { pending, tiers, ids, selectedLow } = pendingSelection(items)
  if (!ids.length) return
  const chosen = new Set(ids)
  const remainingLow = tiers.low - selectedLow
  const lowNote = remainingLow === 0 ? '' : selectedLow === 0 ? '（未勾选）' : `（${remainingLow} 条未勾选）`
  const lines = [
    `共 ${pending} 条：依据充分 ${tiers.high}、依据一般 ${tiers.medium}、已复核 ${tiers.reviewed}、需复核 ${tiers.low}${lowNote}（${across ? '全部目录' : '当前列表'}）`,
    `本次确认所选 ${ids.length} 条。`,
    ...sourceSummary(items.filter((item) => chosen.has(item.id))),
  ]
  if (selectedLow > 0) lines.push(`其中 ${selectedLow} 条需复核，请核对后再确认。`)
  state.busy = true
  updatePreviewToolbar()
  try {
    const ok = await askConfirm({ title: '确认所选建议？', lines, okText: '确认所选' })
    if (ok) return await patchProposals([{ op: 'confirm', proposalIds: ids }])
  } finally {
    state.busy = false
    updatePreviewToolbar()
  }
}

async function excludeSelected() {
  const ids = state.visibleItems.filter((item) => state.selected.has(item.id)).map((item) => item.id)
  if (ids.length) await patchProposals([{ op: 'exclude', proposalIds: ids }])
}

async function unconfirmSelected() {
  const ids = selectedConfirmed()
  if (ids.length) await patchProposals([{ op: 'unconfirm', proposalIds: ids }])
}

function askTargetDirectory(items, initial = '', across = items) {
  const scope = $('retarget-scope')
  scope.replaceChildren(new Option('当前列表勾选项（' + items.length + '）', 'current'),
    new Option('跨目录、跨分类全部勾选项（' + across.length + '）', 'all'))
  scope.hidden = items.length === across.length
  const chosen = () => scope.value === 'all' ? across : items
  scope.onchange = () => {
    const selected = chosen()
    const roots = [...sourceBuckets(selected)].filter(([, files]) => files.length)
    $('retarget-count').textContent = '将 ' + selected.length + ' 个文件移到同一目录。' +
      roots.map(([root, files]) => root + '（' + files.length + '）').join('、')
    $('retarget-form').querySelector('[type=submit]').disabled = !selected.length
  }
  scope.onchange()
  const modal = $('retarget-modal')
  const form = $('retarget-form')
  const input = $('retarget-path')
  input.value = initial
  const toggle = $('retarget-toggle')
  const list = $('retarget-suggestions')
  const key = path => previewPathKey(path.replaceAll('\\', '/').replace(/\/+$/, ''))
  const dirs = new Map()
  for (const root of state.previewScopeRoots) dirs.set(key(root), root)
  // 包含尚未创建的预览目录和上级分类，虚拟分组不作为目标。
  for (const item of state.proposals) {
    let dir = targetDirectory(item.targetPath)
    while (dir && !dirs.has(key(dir))) {
      dirs.set(key(dir), dir)
      const parent = targetDirectory(dir)
      if (parent === dir || !state.previewScopeRoots.some(root => key(parent) === key(root) || key(parent).startsWith(key(root) + '/'))) break
      dir = parent
    }
  }
  function expand(open) {
    list.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    if (open) {
      const current = key(input.value)
      for (const option of list.children) option.setAttribute('aria-current', String(key(option.textContent) === current))
      list.scrollTop = 0
    }
  }
  list.replaceChildren(...[...dirs.values()].sort((a,b) => a.localeCompare(b, 'zh-CN', {numeric:true})).map(dir => {
    const option = el('button', '', dir)
    option.type = 'button'
    option.onclick = () => {
      input.value = dir
      expand(false)
      input.focus()
    }
    return option
  }))
  toggle.onclick = () => expand(list.hidden)
  input.oninput = () => expand(false)
  modal.hidden = false
  input.focus()
  input.select()
  return new Promise((resolve) => {
    const finish = (value) => {
      modal.hidden = true
      expand(false)
      list.replaceChildren()
      input.oninput = toggle.onclick = null
      form.onsubmit = null
      scope.onchange = null
      modal.onkeydown = null
      $('retarget-cancel').onclick = null
      $('retarget-browse').onclick = null
      resolve(value)
    }
    form.onsubmit = (event) => {
      event.preventDefault()
      if (input.value.trim() && chosen().length) {
        finish({ op: 'setTarget', targetPath: input.value.trim(), proposalIds: chosen().map((item) => item.id) })
      }
    }
    modal.onkeydown = (event) => {
      if (event.key === 'Escape') {
        if (list.hidden) finish(null)
        else { expand(false); input.focus() }
      } else if (['ArrowDown', 'ArrowUp'].includes(event.key) &&
          (event.target === input || event.target === toggle || list.contains(event.target))) {
        event.preventDefault()
        if (list.hidden) expand(true)
        const down = event.key === 'ArrowDown'
        const next = list.contains(event.target) && (down ? event.target.nextElementSibling : event.target.previousElementSibling)
        ;(next || (down ? list.firstElementChild : list.lastElementChild))?.focus()
      }
    }
    $('retarget-cancel').onclick = () => finish(null)
    $('retarget-browse').onclick = async () => {
      expand(false)
      try {
        const path = await pickDirectory('选择新的目标目录（必须在授权范围内）')
        if (path && !modal.hidden) input.value = path
      } catch (error) {
        setStatus(`选择目录失败：${error.message}`)
      }
    }
  })
}

async function retargetProposal(proposal) {
  const operation = await askTargetDirectory([proposal], targetDirectory(proposal.targetPath))
  if (!operation) return
  const result = await patchProposals([operation])
  if (result?.applied) closeDrawer()
}

async function retargetSelected() {
  if (state.busy || state.taskStatus !== 'ready') return
  const operation = await askTargetDirectory(retargetItems(state.visibleItems), '', retargetItems(state.proposals))
  if (!operation) return
  state.busy = true
  updatePreviewToolbar()
  try {
    const result = await patchProposals([operation])
    if (!result?.applied) return
    state.category = null
    state.filter = 'all'
    renderPreview()
    if (!result.rejected?.length) setStatus('已更新 ' + result.applied + ' 个文件的目标目录，请核对预览并重新确认。')
  } finally {
    state.busy = false
    updatePreviewToolbar()
  }
}

/* ---------------- 执行与撤销 ---------------- */

function askConfirm({ title, lines, okText = '确认' }) {
  return new Promise((resolve) => {
    $('confirm-title').textContent = title
    const body = $('confirm-body')
    body.replaceChildren()
    for (const line of lines) body.append(el('p', undefined, line))
    $('confirm-ok').textContent = okText
    const modal = $('confirm-modal')
    modal.hidden = false
    const cleanup = (result) => {
      modal.hidden = true
      $('confirm-ok').removeEventListener('click', onOk)
      $('confirm-cancel').removeEventListener('click', onCancel)
      resolve(result)
    }
    const onOk = () => cleanup(true)
    const onCancel = () => cleanup(false)
    $('confirm-ok').addEventListener('click', onOk)
    $('confirm-cancel').addEventListener('click', onCancel)
  })
}

const resultLabels = { success: '成功', failed: '失败', skipped: '跳过', reverted: '已撤销' }

function resetResultView() {
  $('result-query').value = ''
  $('result-filter').value = ''
  renderResultList()
}

function renderResultList(page = 0) {
  const host = $('result-items')
  if (!state.resultFolder) return
  host.replaceChildren()
  renderResultNavigation()
  const scoped = state.resultFolder.files
  const filter = $('result-filter').value
  const words = searchTerms($('result-query').value)
  let rows
  if (!words.length && !filter) {
    rows = resultEntries(state.resultFolder)
    $('result-caption').textContent = '共 ' + scoped.length + ' 个文件' +
      (rows.some(row => row.directory) ? ' · 双击文件夹或按 Enter 进入' : '')
  } else {
    rows = rankedFiles(scoped.filter(item => !filter || filter === item.result), words, true)
    $('result-caption').textContent = state.resultFolder.label + ' · 匹配 ' + rows.length + ' 个文件' +
      (words.length && !rows.length ? '。请尝试更短的关键词，未提取正文的文件只能按名称、路径和分类依据查找。' : '')
  }
  const size = 20
  const pages = Math.max(1, Math.ceil(rows.length / size))
  state.resultPage = Math.max(0, Math.min(page, pages - 1))
  $('result-pages').hidden = pages === 1
  $('result-page').textContent = (state.resultPage + 1) + ' / ' + pages
  $('result-prev').disabled = state.resultPage === 0
  $('result-next').disabled = state.resultPage === pages - 1
  $('result-reset').disabled = !filter && !$('result-query').value
  let headerShown = false
  for (const item of rows.slice(state.resultPage * size, (state.resultPage + 1) * size)) {
    if (item.directory) {
      host.append(resultFolderButton(item.directory))
      continue
    }
    if (!headerShown) {
      host.append(movementHeader(false))
      headerShown = true
    }
    const row = el('div', 'result-row result-columns')
    const info = el('div')
    const paths = el('details', 'result-paths')
    const summary = el('summary')
    summary.append(movementLine(item.fromPath, item.toPath, state.previewScopeRoots, item.result))
    summary.title = '展开完整路径'
    paths.append(summary, el('div', 'path-line', '原路径：' + item.fromPath),
      el('div', 'path-line', '目标路径：' + item.toPath),
      el('div', 'path-line', '当前位置：' + resultPath(item)))
    info.append(paths)
    if (item.errorCode) info.append(el('div', 'reason-line', [item.errorCode, explainError(item.errorCode), item.message].join(' ')))
    if (words.length && item.evidence) {
      const p = item.evidence
      info.append(evidenceLine(p, words))
    }
    const reveal = el('button', 'btn btn-sm', '定位')
    reveal.onclick = () => void revealPath(resultPath(item))
    row.append(info, el('span', item.errorCode ? 'status-bad' : 'status-ok', resultLabels[item.result] ?? item.result), reveal)
    host.append(row)
  }
}

function renderExecution(report) {
  state.hasResult = true
  showStep(4)
  $('revert-summary').textContent = ''
  $('revert-items').replaceChildren()
  $('revert-details').hidden = true
  state.resultItems = report.items
  state.resultTree = buildResultTree(report.items, state.previewScopeRoots)
  state.resultFolder = state.resultTree
  $('result-summary').textContent = '共 ' + report.items.length + ' 个文件'
  const tiles = $('result-tiles')
  tiles.replaceChildren()
  for (const [key, label] of Object.entries(resultLabels)) {
    const count = report.items.filter((item) => item.result === key).length
    if (!count && !['success', 'failed'].includes(key)) continue
    const tile = el('button', 'tile ' + (key === 'success' ? 'ok' : key === 'failed' ? 'fail' : ''))
    tile.append(el('b', undefined, String(count)), el('span', undefined, label))
    tile.onclick = () => {
      state.resultFolder = state.resultTree
      $('result-query').value = ''
      $('result-filter').value = key
      renderResultList()
    }
    tiles.append(tile)
  }
  resetResultView()
  const batches = new Map()
  for (const item of report.items) {
    const id = item.batchId ?? report.executionId
    if (!batches.has(id)) batches.set(id, { success: 0, failed: 0 })
    const counts = batches.get(id)
    if (item.result === 'success' || item.result === 'failed') counts[item.result]++
  }
  const select = $('action-batch')
  select.replaceChildren()
  select.hidden = batches.size < 2
  for (const [id, counts] of batches) {
    const option = el('option', undefined, '第 ' + (select.length + 1) + ' 批 · 成功 ' + counts.success + ' · 失败 ' + counts.failed)
    option.value = id
    select.append(option)
  }
  if (batches.has(report.executionId)) select.value = report.executionId
  select.onchange = () => {
    const current = batches.get(select.value)
    state.lastExecutionId = current?.success && !state.revertedBatchIds.has(select.value) ? select.value : null
    const retry = $('retry-failed')
    retry.hidden = !current?.failed || state.revertedBatchIds.has(select.value) ||
      !report.items.some(item => item.batchId === select.value && item.result === 'failed' &&
        !['E_SOURCE_CHANGED', 'E_MOVE_STATE_UNKNOWN'].includes(item.errorCode))
    retry.onclick = () => void retryFailed({ executionId: select.value })
    $('revert-all').textContent = batches.size > 1 ? '撤销所选批次' : '撤销本次执行'
    updatePreviewToolbar()
  }
  select.onchange()

  renderResultConflicts()
}

/** 结果页也展示未处理的同名冲突，可就地处理（只改建议层）。 */
function renderResultConflicts() {
  const section = $('result-conflicts')
  const host = $('result-conflict-list')
  host.replaceChildren()
  const items = state.previewScopeRoots.length > 1 ? [] : state.conflicts.filter((conflict) => !conflict.resolved)
  section.hidden = items.length === 0
  if (items.length === 0) return
  for (const conflict of items) {
    const card = el('div', 'list-card')
    card.append(el('div', 'file-name', `${conflict.fileName} → ${conflict.targetPath}`))
    const existing = conflict.existing
      ? `既有 ${conflict.existing.size} B（${new Date(conflict.existing.modifiedAt).toLocaleString()}）`
      : '既有文件已不存在'
    const incoming = `待移入 ${conflict.incoming.size} B（${new Date(conflict.incoming.modifiedAt).toLocaleString()}）`
    card.append(el('div', 'hint', `${existing} · ${incoming}`))
    const actions = el('div', 'row')
    actions.style.marginTop = '8px'
    const skip = el('button', 'btn btn-sm', '保留并留在原地')
    skip.type = 'button'
    skip.addEventListener('click', async () => {
      await resolveConflict(conflict.id, 'skipFile')
      renderResultConflicts()
    })
    const keep = el('button', 'btn btn-sm btn-soft', '保留两份并改名')
    keep.type = 'button'
    keep.addEventListener('click', async () => {
      await resolveConflict(conflict.id, 'keepBoth')
      renderResultConflicts()
    })
    actions.append(skip, keep)
    card.append(actions)
    host.append(card)
  }
}

/** FR-14：只定位，不打开内容、不移动/删除。 */
async function revealPath(path) {
  try {
    const result = await invoke('POST /v1/system/reveal', { path })
    setStatus(result.revealed ? '已在资源管理器中定位' : '路径不存在，无法定位')
  } catch (error) {
    setStatus(`定位失败：${error.message}`)
  }
}

/** P06：只重试失败项。 */
async function retryFailed(report) {
  if (!state.taskId || state.busy) return
  state.busy = true
  updatePreviewToolbar()
  setStatus('正在重试失败项…')
  try {
    const retried = await invoke(`POST /v1/tasks/${state.taskId}/executions/${report.executionId}/retry`, {})
    await loadPreview(state.taskId)
    const attempts = new Map(retried.items.map((item) => [item.proposalId, item]))
    state.lastExecutionId = retried.executionId
    renderExecution({ ...retried, items: state.resultItems.map((item) => {
      const attempt = attempts.get(item.proposalId)
      return attempt ? { ...attempt, batchId: retried.executionId, evidence: item.evidence } : item
    }) })
    setStatus(`重试完成：成功 ${retried.counts.success} · 失败 ${retried.counts.failed}`)
    void notifyUser('重试完成', `成功 ${retried.counts.success} · 失败 ${retried.counts.failed}`)
  } catch (error) {
    setStatus(`重试失败：${error.message}`)
  } finally {
    state.busy = false
    updatePreviewToolbar()
    updateStepbar()
  }
}

async function executeConfirmed(across = false) {
  if (!state.taskId || state.busy) return
  const taskId = state.taskId
  const multi = state.previewScopeRoots.length > 1
  const evidence = new Map(state.proposals.map(item => [item.id, item]))
  const ready = across ? readySources() : []
  const { scope, sourceRoots, items: confirmed } = across ? {
    scope:'sources', sourceRoots:ready.map(([root]) => root),
    items:ready.flatMap(([, group]) => group.filter(item => !item.attempted && item.status === 'confirmed')),
  } : executionPlan()
  if (!confirmed.length || confirmed.some(item => item.requiresRescan)) return
  let settings = null
  try {
    settings = await invoke('GET /v1/settings')
  } catch {
    settings = null
  }
  const targetDirs = [...new Set(confirmed.map((item) => item.targetPath.replace(/[\\/][^\\/]*$/, '')))]
  const lines = [
    `将移动 ${confirmed.length} 个文件到 ${targetDirs.length} 个目标目录：`,
    ...targetDirs,
    `每条都会先写事务日志，再移动并校验哈希；撤销窗口 ${settings?.undoWindowHours ?? 24} 小时。`,
    '被修改或被占用的文件将被标记为「不可恢复」，绝不覆盖。',
  ]
  if (taskId !== state.taskId || state.busy) return
  if (multi) {
    lines.unshift(...sourceSummary(confirmed))
    if (state.proposals.some((item) => ['pending', 'conflict'].includes(item.status))) {
      lines.push('其他目录的进度会保留。执行后可返回预览继续确认。')
    }
  }
  const ok = await askConfirm({ title: '确认执行移动？', lines, okText: '确认执行' })
  if (!ok || taskId !== state.taskId || state.busy) return setStatus('已取消执行')

  state.busy = true
  updatePreviewToolbar()
  const reports = []
  try {
    const report = await invoke(`POST /v1/tasks/${taskId}/executions`, {
      scope, sourceRoots,
      selection:confirmed.map(({id, targetPath}) => ({proposalId:id, targetPath})),
    })
    reports.push(report)
    setStatus('执行结束，请核对结果。')
    void notifyUser('执行结束', '请核对本次整理结果')
  } catch (error) {
    setStatus(`执行失败：${error.message}`)
  } finally {
    if (reports.length && state.taskId === taskId) {
      try {
        await loadPreview(taskId)
      } catch (error) {
        console.error('执行后刷新预览失败', error)
      }
      const items = reports.flatMap(report => report.items.map(item => ({
        ...item, batchId: report.executionId, evidence: evidence.get(item.proposalId),
      })))
      renderExecution({executionId:reports.at(-1).executionId, items:[...state.resultItems,...items]})
    }
    state.busy = false
    updatePreviewToolbar()
    updateStepbar()
  }
}

const REVERT_LABEL = { completed: '撤销完成', partially_completed: '部分撤销', failed: '撤销失败' }

function canUndoTask(status) {
  return ['ready', 'completed', 'partially_failed', 'reverted'].includes(status)
}

function pagedRows(host, rows, draw) {
  const body = el('div')
  const bar = el('div', 'row page-controls')
  const previous = el('button', 'btn btn-sm', '上一页')
  const next = el('button', 'btn btn-sm', '下一页')
  const label = el('span', 'hint')
  const size = 25
  let page = 0
  function update() {
    body.replaceChildren()
    for (const row of rows.slice(page * size, (page + 1) * size)) body.append(draw(row))
    if (!rows.length) body.append(el('div', 'empty', '没有符合条件的文件'))
    previous.disabled = page === 0
    next.disabled = (page + 1) * size >= rows.length
    label.textContent = '第 ' + (page + 1) + ' / ' + Math.ceil(rows.length / size) + ' 页 · 共 ' + rows.length + ' 项'
  }
  previous.onclick = () => { page--; update() }
  next.onclick = () => { page++; update() }
  bar.append(previous, label, next)
  host.replaceChildren(body)
  if (rows.length > size) host.append(bar)
  update()
}

function renderRevertItems(host, report, movements) {
  const files = new Map(movements.map(file => [file.id, file]))
  const tabs = el('div', 'view-tabs')
  const list = el('div', 'undo-list')
  const labels = { reverted: '已撤销', notRecoverable: '不可恢复', failed: '撤销失败', skipped: '已跳过' }
  function row(item) {
    const file = files.get(item.executionItemId)
    const path = item.result === 'reverted' ? file?.fromPath : file?.toPath
    const node = el('div', 'result-row')
    const info = el('div')
    info.append(el('div', 'file-name', path?.split(/[\\/]/).pop() || '文件名不可用'))
    if (path) info.append(el('div', 'path-line', path))
    if (item.result !== 'reverted') info.append(el('div', 'reason-line', item.reason || '无法安全还原，请核对文件位置和内容。'))
    node.append(info, el('span', item.result === 'reverted' ? 'tag tag-success' : 'tag tag-failed', labels[item.result]))
    return node
  }
  host.replaceChildren(el('h3', '', '撤销结果'), tabs, list)
  const items = report.items.slice().sort((a, b) => Number(a.result === 'reverted') - Number(b.result === 'reverted'))
  for (const [key, name] of Object.entries({ all: '全部', ...labels })) {
    const matches = key === 'all' ? items : items.filter(item => item.result === key)
    if (!matches.length && key !== 'all') continue
    const button = el('button', 'view-tab', name + ' ' + matches.length)
    button.onclick = () => {
      for (const tab of tabs.children) {
        tab.classList.toggle('is-active', tab === button)
        tab.setAttribute('aria-pressed', String(tab === button))
      }
      pagedRows(list, matches, row)
    }
    tabs.append(button)
  }
  tabs.firstElementChild.click()
}

let undoTimer
function notifyRevert(report) {
  const count = report.items.filter(item => item.result === 'reverted').length
  const text = count + ' 项已还原，' + (report.items.length - count) + ' 项未还原'
  const toast = $('undo-notice')
  toast.textContent = REVERT_LABEL[report.result] + ' · ' + text
  toast.hidden = false
  clearTimeout(undoTimer)
  undoTimer = setTimeout(() => { toast.hidden = true }, 5500)
  void notifyUser(REVERT_LABEL[report.result], text)
}

function renderRecordTree(group, batch, roots, filter, locate = revealPath) {
  const restored = new Set(batch.revert?.items.filter(i => i.result === 'reverted').map(i => i.executionItemId))
  const movements = batch.items.filter(item => !filter || filter === 'all' || item.result === filter)
    .map(item => restored.has(item.id) ? { ...item, result: 'reverted' } : item)
  const root = buildResultTree(movements, roots)
  const layout = el('div', 'record-browser')
  const tree = el('nav', 'record-tree')
  tree.setAttribute('aria-label', '变更目录')
  const pane = el('div', 'record-pane')
  const list = el('div')
  pane.append(movementHeader(false), list)
  layout.append(tree, pane)
  group.append(layout)
  function select(folder) {
    const trail = []
    for (let node = folder; node; node = node.parent) trail.unshift(node.key)
    const all = el('button', 'category', '全部文件 · ' + root.files.length)
    all.setAttribute('aria-pressed', String(folder === root))
    all.onclick = () => select(root)
    tree.replaceChildren(all)
    renderFolderTree(tree, root.children, trail, node => node.files.length, select)
    pagedRows(list, folder.files, item => {
      const row = el('div', 'proposal result-columns')
      const status = el('span', 'tag ' + (item.result === 'failed' ? 'tag-failed' : 'tag-success'), resultLabels[item.result])
      const reveal = el('button', 'btn btn-sm', '定位')
      reveal.onclick = () => void locate(resultPath(item))
      row.append(movementLine(item.fromPath, item.toPath, roots, item.result), status, reveal)
      if (item.errorCode) row.append(el('div', 'reason-line', item.message || item.errorCode))
      return row
    })
  }
  select(root)
}

async function revertExecution(mode) {
  if (!state.taskId || !state.lastExecutionId || state.busy) return
  const taskId = state.taskId
  const executionId = state.lastExecutionId
  state.busy = true
  updatePreviewToolbar()
  try {
    const ok = await askConfirm({
      title: '确认撤销当前批次？',
      lines: [
        `仅处理批次 ${String(executionId).slice(0, 8)}…。`,
        mode === 'recoverableOnly' ? '仅撤销可恢复项。' : '尝试撤销尚未还原的成功项。',
        '撤销前会逐项检查文件。已修改或被占用的文件可能无法还原。',
      ],
      okText: '确认撤销',
    })
    if (!ok || state.taskId !== taskId) return setStatus('已取消撤销')
    setStatus('正在核对并撤销这一批…')
    const report = await invoke(`POST /v1/tasks/${taskId}/reverts`, { executionId, mode })
    if (report.result === 'completed') {
      state.revertedBatchIds.add(executionId)
      state.lastExecutionId = null
    }
    notifyRevert(report)
    await loadPreview(taskId).catch(error => setRecordStatus('刷新预览失败：' + error.message))
    const restored = new Set(report.items.filter((item) => item.result === 'reverted').map((item) => item.executionItemId))
    for (const item of state.resultItems) {
      if (restored.has(item.id)) item.result = 'reverted'
    }
    renderExecution({ executionId, items: state.resultItems })
    $('revert-details').hidden = false
    $('revert-summary').textContent = `${REVERT_LABEL[report.result]}：共 ${report.items.length} 项`
    renderRevertItems($('revert-items'), report, state.resultItems)
    $('revert-details').scrollIntoView({ block: 'nearest' })
    const reverted = report.items.filter((item) => item.result === 'reverted').length
    setStatus(`${REVERT_LABEL[report.result]}：${reverted} 项已还原`)
  } catch (error) {
    setStatus(`撤销失败：${error.message}`)
  } finally {
    state.busy = false
    updatePreviewToolbar()
    updateStepbar()
  }
}

/* ---------------- 规则 / 设置 ---------------- */

async function loadRules() {
  try {
    const settings = await invoke('GET /v1/settings')
    const enabled = settings.suggestNamesFromContent === true
    $('set-suggestNamesFromContent').checked = enabled
    if (state.suggestNamesFromContent !== enabled) {
      state.suggestNamesFromContent = enabled
      if (state.selectionReady) renderPreview()
    }
    state.conflictPolicy = settings.conflictPolicy
    $('set-renameTemplate').value = settings.renameTemplate
    state.exclusionRules = Array.isArray(settings.exclusionRules)
      ? settings.exclusionRules.map((rule) => ({ ...rule, enabled: rule.enabled !== false }))
      : []
    renderExclusionRules()
    setRulesStatus('已读取')
  } catch (error) {
    setRulesStatus(`读取失败：${error.message}`)
  }
}

/* ---------------- 长期排除名单（FR-03） ---------------- */

function exclusionTypeLabel(type) {
  return { dir: '目录', keyword: '关键词', extension: '后缀' }[type] ?? type
}

function renderExclusionRules() {
  const host = $('exclusion-rule-list')
  host.replaceChildren()
  if (state.exclusionRules.length === 0) {
    host.append(emptyGuide('privacy-symbol', '尚未设置长期排除项', '添加私人目录、关键词或文件后缀，以后的扫描会自动跳过匹配的内容。'))
    return
  }
  state.exclusionRules.forEach((rule, index) => {
    const row = el('div', 'chip')
    const left = el('span')
    left.append(el('span', 'pill', exclusionTypeLabel(rule.type)))
    left.append(el('span', undefined, rule.value))
    const right = el('span', 'row')
    const enabled = document.createElement('input')
    enabled.type = 'checkbox'
    enabled.checked = rule.enabled
    enabled.title = '启用/禁用'
    enabled.addEventListener('change', () => {
      state.exclusionRules[index] = { ...rule, enabled: enabled.checked }
      void persistExclusionRules()
    })
    const remove = el('button', 'btn btn-sm btn-danger', '删除')
    remove.type = 'button'
    remove.addEventListener('click', () => {
      state.exclusionRules.splice(index, 1)
      renderExclusionRules()
      void persistExclusionRules()
    })
    right.append(enabled)
    right.append(remove)
    row.append(left, right)
    host.append(row)
  })
}

function currentRuleType() {
  return $('exclusion-rule-type').value
}

async function addExclusionRule() {
  const type = currentRuleType()
  const input = $('exclusion-rule-value')
  const value = input.value.trim()
  if (value === '') return setExclusionStatus('请先填写排除内容')
  if (state.exclusionRules.some((rule) => rule.type === type && rule.value === value)) {
    return setExclusionStatus('该排除项已存在')
  }
  state.exclusionRules.push({ type, value, enabled: true })
  input.value = ''
  renderExclusionRules()
  await persistExclusionRules()
}

async function persistExclusionRules() {
  try {
    await invoke('PATCH /v1/settings', { exclusionRules: state.exclusionRules })
    setExclusionStatus(`已自动保存 ${state.exclusionRules.length} 条排除项`)
  } catch (error) {
    setExclusionStatus(`保存失败：${error.message}`)
  }
}

async function pickRuleDirectory() {
  try {
    const path = await pickDirectory('选择要长期排除的目录')
    if (!path) return
    if (state.exclusionRules.some((rule) => rule.type === 'dir' && rule.value === path)) {
      setExclusionStatus('该目录已在长期排除名单中')
      return
    }
    state.exclusionRules.push({ type: 'dir', value: path, enabled: true })
    renderExclusionRules()
    await persistExclusionRules()
  } catch (error) {
    setExclusionStatus(`选择目录失败：${error.message}`)
  }
}

async function saveRules() {
  const patch = {
    renameTemplate: $('set-renameTemplate').value,
    suggestNamesFromContent: $('set-suggestNamesFromContent').checked,
  }
  try {
    const saved = await invoke('PATCH /v1/settings', patch)
    await loadRules()
    state.conflictPolicy = saved.conflictPolicy
    setRulesStatus('已保存')
  } catch (error) {
    setRulesStatus(`保存失败：${error.message}`)
  }
}

/* ---------------- 本机模型 Provider（ADR-004） ---------------- */

function setModelStatus(text) {
  $('model-status').textContent = text
}

async function loadModelConfig() {
  try {
    const config = await invoke('GET /v1/model/config')
    $('set-modelProvider').value = config.mode
    $('set-modelBaseUrl').value = config.baseUrl ?? ''
    $('set-modelName').value = config.model ?? ''
    $('model-bar').textContent =
      config.mode === 'local'
        ? '本地模型'
        : '本地规则'
    setModelStatus('')
  } catch (error) {
    setModelStatus(`读取失败：${error.message}`)
  }
}

async function saveModelConfig() {
  const mode = $('set-modelProvider').value
  try {
    await invoke('PATCH /v1/model/config', {
      mode,
      baseUrl: $('set-modelBaseUrl').value,
      model: $('set-modelName').value,
    })
    await loadModelConfig()
    void checkHealth()
    const modeLabel = mode === 'local' ? '本地模型' : '本地规则'
    setModelStatus('已保存：' + modeLabel)
  } catch (error) {
    setModelStatus(`保存失败：${error.message}`)
  }
}

async function discoverModel() {
  setModelStatus('正在探测本机模型（只读模型列表，不发送文件）…')
  try {
    const result = await invoke('POST /v1/model/discover', {})
    const reachable = result.candidates.filter((entry) => entry.reachable && entry.models.length > 0)
    if (reachable.length === 0) {
      setModelStatus(result.note)
      return
    }
    const first = reachable[0]
    $('set-modelProvider').value = 'local'
    $('set-modelBaseUrl').value = first.baseUrl
    $('set-modelName').value = first.models[0]
    const summary = reachable
      .map((entry) => `${entry.baseUrl} → ${entry.models.slice(0, 3).join(' / ')}`)
      .join('；')
    try {
      await invoke('PATCH /v1/model/config', {
        mode: 'local',
        baseUrl: first.baseUrl,
        model: first.models[0],
      })
      await loadModelConfig()
      setModelStatus(`已发现本机服务：${summary}（已自动保存并使用第一个模型）`)
    } catch (error) {
      setModelStatus(`已发现本机服务：${summary}，但自动保存失败：${error.message}`)
    }
  } catch (error) {
    setModelStatus(`探测失败：${error.message}`)
  }
}

async function testModel() {
  setModelStatus('测试中…')
  try {
    const result = await invoke('POST /v1/model/test')
    setModelStatus(result.ok ? `连接正常（${result.latencyMs} ms）` : `连接失败：${result.error}`)
  } catch (error) {
    setModelStatus(`测试失败：${error.message}`)
  }
}

async function previewModelPayload() {
  try {
    const preview = await invoke('POST /v1/model/preview', {})
    const lines = [preview.note, '']
    if (preview.items.length === 0) lines.push('（当前没有可预览的建议）')
    for (const item of preview.items) {
      lines.push(`${item.fileName} · ${item.relPath}${item.snippet ? ` · 片段：${item.snippet}` : ' · 片段：空'}`)
    }
    await askConfirm({ title: '发送给模型的内容（预览）', lines, okText: '知道了' })
  } catch (error) {
    setModelStatus(`预览失败：${error.message}`)
  }
}

/* ---------------- 记录页（FR-15） ---------------- */

let recordFilter = ''

function taskStatusTag(status) {
  const cls =
    { completed: 'success', partially_failed: 'failed', reverted: 'excluded', cancelled: 'excluded' }[status] ?? 'pending'
  return el('span', `tag tag-${cls}`, TASK_LABEL[status] ?? status)
}

async function loadRecords() {
  const host = $('record-list')
  host.replaceChildren(el('div', 'empty', '加载中…'))
  try {
    const page = await invoke('GET /v1/tasks', { status: recordFilter || undefined, limit: 50 })
    state.records = page.items
  } catch (error) {
    host.replaceChildren(el('div', 'empty', `加载失败：${error.message}`))
    return
  }
  renderRecords()
}

async function loadRecoveryReviews() {
  const host = $('recovery-review-items')
  const status = $('recovery-review-status')
  try {
    const { items } = await invoke('GET /v1/recovery')
    host.replaceChildren()
    status.textContent = items.length ? '' : '暂无异常恢复记录。'
    const labels = { prepare: '待恢复', applied: '待核对', unknown: '结果未知', interrupted: '任务中断', committed: '确认已移动', rolledBack: '确认未移动' }
    for (const item of items) {
      const card = el('div', 'list-card')
      card.append(el('div', 'file-name', labels[item.state] ?? item.state))
      if (item.fromPath) card.append(el('div', 'path-line', `原位置：${item.fromPath}`))
      if (item.toPath) card.append(el('div', 'path-line', `目标位置：${item.toPath}`))
      if (item.tmpPath) card.append(el('div', 'path-line', `临时位置：${item.tmpPath}`))
      if (item.taskId && !item.fromPath) card.append(el('div', 'path-line', `任务：${item.taskId.slice(0, 8)}`))
      card.append(el('p', 'hint', item.reason))
      if (item.canResolve) {
        const actions = el('div', 'row')
        for (const [resolution, label] of [['committed', '核对为已移动'], ['rolledBack', '核对为未移动']]) {
          const button = el('button', 'btn btn-sm', label)
          button.type = 'button'
          button.addEventListener('click', () => void confirmRecoveryItem(item, resolution, label))
          actions.append(button)
        }
        card.append(actions)
      }
      host.append(card)
    }
  } catch (error) {
    host.replaceChildren()
    status.textContent = `读取恢复记录失败：${error.message}`
  }
}

async function confirmRecoveryItem(item, resolution, label) {
  if (state.busy) return
  state.busy = true
  try {
    if (!await askConfirm({ title: `${label}？`, lines: ['程序会核对文件内容和位置，仅修正应用记录。'], okText: '核对并确认' })) return
    await invoke(`POST /v1/recovery/${item.executionItemId}`, { resolution, expectedSequence: item.sequence })
    await loadRecoveryReviews()
    await loadRecords()
  } catch (error) {
    $('recovery-review-status').textContent = `无法确认：${error.message}`
  } finally {
    state.busy = false
  }
}

function renderRecords() {
  const host = $('record-list')
  host.replaceChildren()
  if (!state.records || state.records.length === 0) {
    host.append(recordFilter
      ? emptyGuide('history-symbol', '没有符合条件的记录', '尝试切换到其他状态，或查看所有整理记录。', '查看全部', () => $('record-tabs').firstElementChild.click())
      : emptyGuide('history-symbol', '还没有整理记录', '从选择文件夹开始。整理后，你可以在这里查看每次变更，或撤销已完成的移动。', '前往整理', () => showPage('organize')))
    return
  }
  for (const task of state.records) {
    const row = el('div', 'result-row')
    const info = el('div')
    const head = el('div', 'file-name')
    head.append(el('span', undefined, task.rangeRoots.map((scope) => scope.path).join('、') || '（无授权范围）'))
    if (task.status === 'ready' && task.hasExecutionHistory) head.append(el('span', 'tag tag-success', '已有执行记录'))
    head.append(taskStatusTag(task.status))
    info.append(head)
    const meta = el('div', 'path-line')
    meta.textContent =
      `${new Date(task.createdAt).toLocaleString()} · 扫描 ${task.stats.filesScanned} · 建议 ${task.stats.proposalsTotal}` +
      ` · 已执行 ${task.stats.executed} · 失败 ${task.stats.failed}`
    info.append(meta)
    const actions = el('div', 'row')
    if (task.status === 'ready') {
      const resume = el('button', 'btn btn-sm btn-primary', '继续整理')
      resume.type = 'button'
      resume.addEventListener('click', () => void continueTask(task))
      actions.append(resume)
    }
    const view = el('button', 'btn btn-sm', '查看变更清单')
    view.type = 'button'
    view.addEventListener('click', () => void openTaskDetail(task))
    actions.append(view)
    if (task.status === 'ready' && task.hasExecutionHistory === false) {
      const remove = el('button', 'btn btn-sm btn-danger', '删除本次整理')
      remove.type = 'button'
      remove.addEventListener('click', () => void deleteTaskRecord(task.id, setRecordStatus))
      actions.append(remove)
    }
    row.append(info, actions)
    host.append(row)
  }
}

function setRecordStatus(message) {
  $('record-status').textContent = message
}

async function deleteTaskRecord(taskId, reportStatus) {
  if (state.taskId === taskId && state.busy) return
  const ok = await askConfirm({
    title: '删除本次整理？',
    lines: ['只删除本次扫描的建议与记录，不会删除任何文件。'],
    okText: '删除整理记录',
  })
  if (!ok) return
  try {
    await invoke(`DELETE /v1/tasks/${taskId}`)
    if (state.taskId === taskId) {
      clearTaskPreview()
      closeDrawer()
    }
    state.recordDetail = null
    $('record-detail').hidden = true
    showPage('records')
    setRecordStatus('已删除本次整理记录')
  } catch (error) {
    reportStatus(`删除整理记录失败：${error.message}`)
  }
}

/** P08：把「待确认」任务带回整理预览（不重新扫描，不写物理层）。 */
async function continueTask(task) {
  if (state.scanning || state.busy) return
  clearTaskPreview()
  state.scanning = true
  $('scan-progress').hidden = true
  showStep(2)
  state.taskId = task.id
  state.taskStatus = 'ready'
  state.lastExecutionId = null
  state.selectionReady = false
  exclusionChildren.clear()
  state.dirs = task.rangeRoots.map((scope) => scope.path)
  state.exclusions = structuredClone(task.exclusions)
  for (const input of document.querySelectorAll('#type-row input')) {
    input.checked = task.includeTypes.includes(input.value)
  }
  renderExclusions()
  renderDirs()
  updateScanButton()
  showPage('organize')
  setStatus(`已恢复任务 ${String(task.id).slice(0, 8)}…，载入预览中…`)
  try {
    await loadPreview(task.id)
    if (state.proposals.some((item) => item.attempted)) {
      const history = await invoke(`GET /v1/tasks/${task.id}/executions`)
      const evidence = new Map(state.proposals.map((item) => [item.id, item]))
      const latest = new Map()
      for (const batch of history.items) {
        if (batch.revert?.result === 'completed') state.revertedBatchIds.add(batch.executionId)
        const restored = new Set(batch.revert?.items.filter(i => i.result === 'reverted').map(i => i.executionItemId))
        for (const item of batch.items) {
          if (latest.has(item.proposalId)) continue
          latest.set(item.proposalId, {
            ...item, batchId: batch.executionId, evidence: evidence.get(item.proposalId),
            result: restored.has(item.id) ? 'reverted' : item.result,
          })
        }
      }
      const items = [...latest.values()]
      if (items.length) renderExecution({ executionId: items[0].batchId, items })
      continueSources()
    }
    setStatus('已恢复待确认任务，可继续勾选/确认/执行')
    $('analysis-summary').textContent = '已从记录恢复，共 ' + state.counts.total + ' 条建议。'
    showStep(3)
  } catch (error) {
    setStatus(`恢复任务失败：${error.message}`)
    clearTaskPreview()
  } finally {
    state.scanning = false
    updateScanButton()
    updateStepbar()
  }
}

async function openTaskDetail(task, focusBatch) {
  let page
  try {
    page = await invoke(`GET /v1/tasks/${task.id}/executions`)
  } catch (error) {
    return setStatus(`读取记录失败：${error.message}`)
  }
  state.recordDetail = { task, page }
  renderRecordDetail()
  $('record-detail').hidden = false
  const index = page.items.findIndex(item => item.executionId === focusBatch)
  const focus = $('record-items').children[index] ?? $('record-detail')
  focus.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function renderRecordDetail() {
  const detail = state.recordDetail
  if (!detail) return
  const { task, page: detailPage } = detail

  $('record-detail-title').textContent =
    `变更清单 · ${task.rangeRoots.map((scope) => scope.path).join('、') || String(task.id).slice(0, 8)}`

  const tiles = $('record-detail-tiles')
  tiles.replaceChildren()
  const totals = detailPage.items.reduce(
    (acc, batch) => {
      acc.success += batch.counts.success
      acc.failed += batch.counts.failed
      if (batch.revert?.result === 'completed') acc.reverted += 1
      return acc
    },
    { success: 0, failed: 0, reverted: 0 },
  )
  const tile = (cls, value, label) => {
    const node = el('div', `tile ${cls}`)
    node.append(el('b', undefined, String(value)), el('span', undefined, label))
    return node
  }
  tiles.append(tile('ok', totals.success, '已成功移动'))
  tiles.append(tile('fail', totals.failed, '失败'))
  tiles.append(tile('', detailPage.items.length, '执行批次'))
  tiles.append(tile('', totals.reverted, '已撤销批次'))

  const host = $('record-items')
  host.replaceChildren()

  if (detailPage.items.length === 0) {
    host.append(el('div', 'empty', '该任务还没有执行批次（可能只扫描未执行）。'))
    return
  }

  const filter = state.recordItemFilter
  const roots = task.rangeRoots.map((scope) => scope.path)
  for (const [index, batch] of detailPage.items.entries()) {
    const group = el('div', 'preview-group')
    const head = el('div', 'group-title')
    head.append(el('strong', undefined, `第 ${detailPage.items.length - index} 批`))
    head.append(el('span', 'tag tag-success', `成功 ${batch.counts.success}`))
    if (batch.counts.failed > 0) head.append(el('span', 'tag tag-failed', `失败 ${batch.counts.failed}`))
    if (batch.revert) head.append(el('span', 'tag tag-excluded', REVERT_LABEL[batch.revert.result]))
    if (batch.finishedAt) head.append(el('span', 'hint', new Date(batch.finishedAt).toLocaleString()))
    head.append(el('span', 'spacer'))
    if (batch.counts.success > 0 && batch.revert?.result !== 'completed' && canUndoTask(task.status)) {
      const revert = el('button', 'btn btn-sm btn-danger', batch.revert ? '重试撤销' : '撤销这批')
      revert.type = 'button'
      revert.addEventListener('click', () => void revertFromHistory(task, batch))
      head.append(revert)
    }
    group.append(head)

    if (batch.revert) {
      const results = el('section', 'undo-report')
      group.append(results)
      renderRevertItems(results, batch.revert, batch.items)
    }
    renderRecordTree(group, batch, roots, filter)
    host.append(group)
  }
}

async function revertFromHistory(task, batch) {
  const ok = await askConfirm({
    title: '确认撤销这批执行？',
    lines: [
      `批次 ${String(batch.executionId).slice(0, 8)}… 共成功 ${batch.counts.success} 项。`,
      '撤销前会逐项检查文件。已修改或正在使用的文件将跳过，不会被覆盖。',
      '撤销窗口以「规则」页设置为准，超时会被拒绝。',
    ],
    okText: '确认撤销',
  })
  if (!ok) return
  try {
    const report = await invoke(`POST /v1/tasks/${task.id}/reverts`, { executionId: batch.executionId, mode: 'all' })
    notifyRevert(report)
    if ($('recovery-review').open) void loadRecoveryReviews()
    await loadRecords()
    const reverted = report.items.filter((item) => item.result === 'reverted').length
    setRecordStatus(`${REVERT_LABEL[report.result]}：${reverted} 项已还原`)
    const refreshed = state.records?.find((item) => item.id === task.id)
    await openTaskDetail(refreshed ?? task, batch.executionId)
  } catch (error) {
    setRecordStatus(`撤销失败：${error.message}`)
  }
}

/* ---------------- 查找页（FR-13、FR-14） ---------------- */

function currentScope() {
  const checked = document.querySelector('input[name="search-scope"]:checked')
  return checked instanceof HTMLInputElement && checked.value === 'index' ? 'index' : 'records'
}

async function loadIndexes() {
  const host = $('index-list')
  try {
    const page = await invoke('GET /v1/indexes')
    state.indexes = page.items
  } catch (error) {
    host.replaceChildren(el('div', 'empty', `读取索引失败：${error.message}`))
    return
  }
  renderIndexList()
}

function renderIndexList() {
  const host = $('index-list')
  host.replaceChildren()
  if (!state.indexes || state.indexes.length === 0) {
    host.append(el('div', 'empty', '还没有索引：选择一个目录建立索引后，该范围才可检索。'))
    return
  }
  for (const info of state.indexes) {
    const row = el('div', 'chip')
    row.append(el('span', undefined, `${info.roots[0]} · ${info.documentCount} 个文档`))
    const actions = el('span', 'row')
    const remove = el('button', 'btn btn-sm btn-danger', '清除索引')
    remove.type = 'button'
    remove.addEventListener('click', async () => {
      const ok = await askConfirm({
        title: '清除索引？',
        lines: ['只删除检索索引，不触碰任何用户文件。', `范围：${info.roots[0]}`],
        okText: '清除',
      })
      if (!ok) return
      try {
        await invoke(`DELETE /v1/indexes/${info.indexId}`)
        if (currentScope() === 'index') resetSearchChat()
        await loadIndexes()
        setStatus('索引已清除')
      } catch (error) {
        setStatus(`清除失败：${error.message}`)
      }
    })
    actions.append(remove)
    row.append(actions)
    host.append(row)
  }
}

async function addIndexRoot() {
  try {
    const path = await pickDirectory('选择要建立索引的目录')
    if (!path) return
    const page = await invoke('POST /v1/indexes', { roots: [path], rebuild: true })
    if (currentScope() === 'index') resetSearchChat()
    await loadIndexes()
    setStatus(`索引已建立：${page.items.map((item) => `${item.roots[0]}（${item.documentCount}）`).join('、')}`)
  } catch (error) {
    setStatus(`建立索引失败：${error.message}`)
  }
}

let searchSequence = 0
let searchHistory = []

function resetSearchChat() {
  ++searchSequence
  searchHistory = []
  $('search-result').replaceChildren()
  $('search-input').value = ''
  $('search-btn').disabled = false
}

async function runSearch(strategy = 'localModel') {
  const input = $('search-input')
  const query = input.value.trim()
  if (!query || $('search-btn').disabled) return
  const host = $('search-result')
  const sequence = ++searchSequence
  const answer = el('div', 'search-answer', strategy === 'localModel' ? '正在理解问题并查找本地文件…' : '正在查找…')
  const question = el('div', 'search-question', query)
  host.append(question, answer)
  host.scrollTop = host.scrollHeight
  input.value = ''
  input.focus()
  $('search-btn').disabled = true
  const scope = currentScope() === 'index'
    ? { type: 'index', roots: (state.indexes ?? []).map(item => item.roots[0]) }
    : { type: 'records' }
  try {
    const result = await invoke('POST /v1/search', {
      query, scope, limit: 50, strategy,
      ...(strategy === 'localModel' ? { history: searchHistory } : {}),
    })
    if (sequence !== searchSequence) return
    searchHistory = [...searchHistory, query].slice(-6)
    renderSearchResults(answer, result, scope)
  } catch (error) {
    if (sequence === searchSequence) answer.textContent = '查找失败：' + error.message
  } finally {
    if (sequence === searchSequence) {
      $('search-btn').disabled = false
      host.scrollTop = question.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop - 12
    }
  }
}

function searchResultRow(item, scope) {
  const row = el('div', 'search-row')
  const name = el('div', 'movement-name')
  const extension = item.name.lastIndexOf('.') > 0 ? item.name.slice(item.name.lastIndexOf('.') + 1).toUpperCase() : ''
  const badge = el('span', 'file-kind', extension.slice(0, 4) || '文件')
  badge.dataset.kind = extension
  const text = el('div')
  const title = el('div', 'movement-title', item.name)
  title.title = item.name
  const metaText = [
    item.type,
    typeof item.size === 'number' ? `${item.size} B` : '',
    item.modifiedAt ? new Date(item.modifiedAt).toLocaleString() : '',
  ].filter(Boolean).join(' · ')
  const meta = el('div', 'previous-name', metaText || '—')
  meta.title = metaText || '—'
  text.append(title, meta)
  name.append(badge, text)
  row.append(name)
  const path = el('span', 'search-path', item.path)
  path.title = item.path
  row.append(path)
  const snippet = el('span', 'search-snippet', item.snippet || '—')
  snippet.title = item.snippet || ''
  row.append(snippet)
  const actions = el('div', 'row-actions search-actions')
  if (item.actions?.includes('open')) {
    const open = el('button', 'btn btn-sm', '打开文件')
    open.type = 'button'
    open.addEventListener('click', async () => {
      try {
        await invoke('POST /v1/search/open', { fileId: item.fileId, scope })
        setStatus('已交给系统默认应用')
      } catch (error) {
        setStatus(`打开失败：${error.message}`)
      }
    })
    actions.append(open)
  }
  const reveal = el('button', 'btn btn-sm', '在文件夹中显示')
  reveal.type = 'button'
  reveal.disabled = !item.actions?.includes('revealInFolder')
  reveal.addEventListener('click', async () => {
    try {
      const result = await invoke('POST /v1/search/reveal', { fileId: item.fileId, scope })
      setStatus(result.revealed ? '已在资源管理器中定位' : '无法定位文件')
    } catch (error) {
      setStatus(`定位失败：${error.message}`)
    }
  })
  actions.append(reveal)
  row.append(actions)
  return row
}

function renderSearchResults(host, result, scope) {
  const items = result.items.filter(item => !item.stale)
  const first = items[0]
  const count = result.items.length === 50 ? '本次显示 ' : '找到 '
  host.replaceChildren(el('div', '', first
    ? count + items.length + ' 份可用文件，最匹配的是「' + first.name + '」。'
    : '当前范围内没有找到可用文件。可以换个关键词，或检查目录索引。'))
  host.append(el('div', 'hint', result.note + (result.staleCount ? ' · 已忽略 ' + result.staleCount + ' 条失效记录' : '')))
  if (!items.length) return
  const table = el('div', 'search-table')
  const header = el('div', 'search-row search-header')
  header.append(el('span', '', '文件名'), el('span', '', '所在位置'), el('span', '', '匹配片段'), el('span', '', '操作'))
  table.append(header)
  const visible = el('div', 'search-rows')
  const more = el('details', 'search-more')
  if (items.length > 3) more.append(el('summary', '', '查看其余 ' + (items.length - 3) + ' 份文件'))
  for (const [index, item] of items.entries()) {
    const row = searchResultRow(item, scope)
    if (index < 3) visible.append(row)
    else more.append(row)
  }
  table.append(visible)
  if (items.length > 3) table.append(more)
  host.append(table)
}

async function clearApplicationData() {
  if (state.busy || state.scanning) return
  const button = $('clear-application-data')
  const status = $('clear-application-status')
  state.busy = true
  button.disabled = true
  try {
    const ok = await askConfirm({
      title: '清除全部整理数据？',
      lines: ['当前设备的整理记录、撤销记录、查找索引、分类缓存和应用日志将被清除。',
        '清除后无法从应用内撤销此前的整理。用户文件和所有设置都会保留。'],
      okText: '确认清除整理数据',
    })
    if (!ok) return
    const result = await invoke('DELETE /v1/settings/application-data', { confirm: true })
    resetSearchChat()
    clearTaskPreview()
    closeDrawer()
    state.records = []
    state.recordDetail = null
    state.indexes = []
    $('record-detail').hidden = true
    $('record-items').replaceChildren()
    $('result-items').replaceChildren()
    $('recovery-review-items').replaceChildren()
    renderRecords()
    renderIndexList()
    const incomplete = []
    if (!result.databaseCompacted || !result.walTruncated) incomplete.push('数据库空间尚未完成压缩或清理，可稍后重试')
    if (result.logs.failed.length) incomplete.push(`未清除日志：${result.logs.failed.join('、')}`)
    status.textContent = `已清除 ${result.tasksCleared} 次整理和 ${result.indexDocumentsCleared} 条索引。${incomplete.join('。')}`
  } catch (error) {
    status.textContent = `清除未完成：${error.message}`
  } finally {
    state.busy = false
    button.disabled = false
    updatePreviewToolbar()
  }
}

/* ---------------- 健康检查 ---------------- */

function emptyGuide(icon, title, description, action, onClick) {
  const panel = el('div', 'empty-guide')
  panel.append($(icon).content.cloneNode(true), el('h3', '', title), el('p', '', description))
  if (action) {
    const button = el('button', 'btn btn-primary', action)
    button.onclick = onClick
    panel.append(button)
  }
  return panel
}

function renderHealth(data, host = $('health-overview')) {
  host.replaceChildren()
  function line(label, value, tone = '') {
    const row = el('div')
    const text = el('dd', '', value)
    text.dataset.tone = tone
    row.append(el('dt', '', label), text)
    host.append(row)
  }
  const model = data?.model
  const mode = { rules: '本地规则', local: '本地模型', cloud: '云端模型' }
  const status = { ready: '已配置', loading: '加载中', unavailable: '暂不可用' }
  line('本地数据库', data?.db?.ok ? '正常' : data?.db ? '需要检查' : '未获取', data?.db?.ok ? 'ok' : 'warn')
  line('分类方式', mode[model?.mode] ?? '未获取')
  if (model && model.mode !== 'rules') line('模型配置', status[model.status] ?? '未知', model.status === 'ready' ? 'ok' : 'warn')
  line('应用版本', data?.version || '未获取')
}

async function checkHealth() {
  try {
    const result = await window.folio.invoke('GET /v1/health')
    const ok = result.status === 200 && result.body?.db?.ok === true
    renderHealth(result.body)
    const label = ok ? '正常' : '需要检查'
    $('health').textContent = label
    $('health-bar').textContent = label
    $('health-dot').dataset.state = ok ? 'ok' : 'error'
    $('log').textContent = JSON.stringify(result.body, null, 2)
  } catch (error) {
    renderHealth(null)
    $('health').textContent = '不可用'
    $('health-bar').textContent = '不可用'
    $('health-dot').dataset.state = 'error'
    $('log').textContent = String(error)
  }
}

/* ---------------- 事件绑定 ---------------- */

// 拖放只打开系统选择器。目录以主进程返回的选择结果为准。
const folderZone = $('folder-zone')
for (const kind of ['dragover', 'drop']) {
  window.addEventListener(kind, event => {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault()
  })
}
folderZone.ondragover = event => {
  if (!event.dataTransfer.types.includes('Files') || state.scanning) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'copy'
  folderZone.classList.add('drag-over')
}
folderZone.ondragleave = event => {
  if (!folderZone.contains(event.relatedTarget)) folderZone.classList.remove('drag-over')
}
folderZone.ondrop = event => {
  event.preventDefault()
  folderZone.classList.remove('drag-over')
  if (state.scanning || state.busy) return
  const { items } = event.dataTransfer
  if (items.length !== 1 || !items[0].webkitGetAsEntry()?.isDirectory) {
    setStatus('请一次拖入一个文件夹，或点击「选择文件夹」进行多选。')
    return
  }
  void addDirectory()
}
$('quick-guide').onclick = () => $('guide-replay').click()
$('pick-dir').addEventListener('click', addDirectory)
$('pick-exclude-dir').addEventListener('click', showExclusionChoices)
$('add-keyword').addEventListener('click', () => addExclusion('keywords'))
$('add-ext').addEventListener('click', () => addExclusion('extensions'))
$('scan').addEventListener('click', startScan)
$('pause-scan').addEventListener('click', pauseScan)
$('resume-scan').addEventListener('click', resumeScan)
$('cancel-scan').addEventListener('click', cancelScan)
$('refresh').addEventListener('click', checkHealth)
for (const id of ['result-query', 'result-filter']) {
  $(id).addEventListener('input', () => renderResultList())
}
$('result-back').onclick = () => selectResultFolder(state.resultFolder.parent)
$('result-reset').onclick = resetResultView
$('result-prev').onclick = () => renderResultList(state.resultPage - 1)
$('result-next').onclick = () => renderResultList(state.resultPage + 1)
$('continue-sources').addEventListener('click', continueSources)
$('new-round').addEventListener('click', newRound)
$('restart-preview').addEventListener('click', newRound)
$('type-row').addEventListener('change', () => {
  invalidatePreview()
  updateScanButton()
})
$('select-all-pending').addEventListener('click', () => setPreviewSelection(true))
$('clear-preview-selection').addEventListener('click', () => setPreviewSelection(false))
$('confirm-selected').addEventListener('click', () => confirmSelected())
$('confirm-across').addEventListener('click', () => confirmSelected(true))
$('exclude-selected').addEventListener('click', excludeSelected)
$('unconfirm-selected').addEventListener('click', unconfirmSelected)
$('retarget-selected').addEventListener('click', retargetSelected)
$('execute-confirmed').addEventListener('click', () => executeConfirmed())
$('execute-sources').addEventListener('click', () => executeConfirmed(true))
$('revert-all').addEventListener('click', () => revertExecution('all'))
$('revert-recoverable').addEventListener('click', () => revertExecution('recoverableOnly'))
$('save-rules').addEventListener('click', saveRules)
$('pick-rule-dir').addEventListener('click', pickRuleDirectory)
$('exclusion-rule-value').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.isComposing) return
  event.preventDefault()
  void addExclusionRule()
})
$('exclusion-rule-type').addEventListener('change', () => {
  $('pick-rule-dir').hidden = currentRuleType() !== 'dir'
  $('exclusion-rule-value').placeholder = currentRuleType() === 'dir'
    ? '输入目录路径后按回车，或选择目录' : currentRuleType() === 'keyword'
      ? '输入关键词后按回车' : '输入后缀后按回车，例如 .tmp'
})
$('save-model-config').addEventListener('click', saveModelConfig)
$('discover-model').addEventListener('click', discoverModel)
$('set-modelProvider').addEventListener('change', () => {
  if ($('set-modelProvider').value !== 'local') return
  if ($('set-modelBaseUrl').value.trim() === '') $('set-modelBaseUrl').value = 'http://127.0.0.1:11434/v1'
  // 选到本地模型且还没填端点时，顺手探测一次，省掉“先查端口再手填”的步骤。
  if ($('set-modelName').value.trim() === '') void discoverModel()
})
$('test-model').addEventListener('click', testModel)
$('preview-model').addEventListener('click', previewModelPayload)
$('drawer-close').addEventListener('click', closeDrawer)
for (const chip of document.querySelectorAll('#preview-card .count-chip')) {
  const activate = () => {
    const next = chip.dataset.filter ?? 'all'
    if (next === 'conflict' && pendingCollisions().length) return openNameReview()
    state.filter = state.filter === next ? 'all' : next
    renderPreview()
  }
  chip.addEventListener('click', activate)
  chip.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      activate()
    }
  })
}

$('folder-query').addEventListener('input', renderPreview)
$('review-conflicts').onclick = openNameReview
$('review-names').onclick = () => reviewNames()
for (const button of document.querySelectorAll('[data-close]')) {
  button.onclick = () => button.closest('dialog').close()
}
document.body.append($('name-dialog'))
$('name-dialog').addEventListener('close', () => {
  if (!$('conflict-list').closest('.page').hidden) {
    if ($('name-dialog').returnValue === 'updated') {
      if ($('compare-dialog').open) $('compare-dialog').close()
      refreshRelatedReview()
    }
  }
})
$('delete-preview-task').addEventListener('click', () => {
  if (state.taskId) void deleteTaskRecord(state.taskId, setStatus)
})
$('refresh-records').addEventListener('click', () => void loadRecords())

$('record-tabs').addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement) || !('status' in target.dataset)) return
  recordFilter = target.dataset.status ?? ''
  for (const tab of document.querySelectorAll('#record-tabs .view-tab')) {
    tab.classList.toggle('is-active', tab === target)
  }
  void loadRecords()
})

$('record-detail-close').addEventListener('click', () => {
  $('record-detail').hidden = true
  state.recordDetail = null
})

$('export-items').addEventListener('click', exportChangeList)

async function exportChangeList() {
  const detail = state.recordDetail
  if (!detail) return
  setStatus('正在生成变更清单…')
  try {
    const result = await invoke(`POST /v1/tasks/${detail.task.id}/exports`, { format: 'csv' })
    if (result.canceled) return setStatus('已取消导出')
    setStatus(`已导出 ${result.rowCount} 行：${result.path}`)
  } catch (error) {
    setStatus(`导出失败：${error.message}`)
  }
}

$('record-item-tabs').addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof HTMLElement) || !('itemStatus' in target.dataset)) return
  state.recordItemFilter = target.dataset.itemStatus || 'all'
  for (const tab of document.querySelectorAll('#record-item-tabs .view-tab')) {
    tab.classList.toggle('is-active', tab === target)
  }
  renderRecordDetail()
})

$('search-btn').addEventListener('click', () => void runSearch())
$('new-search').onclick = () => { resetSearchChat(); $('search-input').focus() }
$('search-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.isComposing) void runSearch()
})
$('add-index-root').addEventListener('click', addIndexRoot)
$('refresh-index').addEventListener('click', () => void loadIndexes())
$('clear-application-data').addEventListener('click', () => void clearApplicationData())
$('refresh-recovery-review').addEventListener('click', () => void loadRecoveryReviews())
$('recovery-review').addEventListener('toggle', () => {
  if ($('recovery-review').open) void loadRecoveryReviews()
})

document.querySelectorAll('input[name="search-scope"]').forEach((radio) => {
  radio.addEventListener('change', () => {
    resetSearchChat()
    $('index-panel').hidden = currentScope() !== 'index'
    if (currentScope() === 'index') void loadIndexes()
  })
})

document.querySelectorAll('#nav .nav-item[data-page]').forEach((item) => {
  item.addEventListener('click', () => showPage(item.dataset.page))
})

$('to-preview').addEventListener('click', () => showStep(3))
$('collapse-preview-groups').addEventListener('click', () => setPreviewGroupsCollapsed(true))
$('expand-preview-groups').addEventListener('click', () => setPreviewGroupsCollapsed(false))

$('exclude-lists').addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof HTMLButtonElement)) return
  const { kind, value } = target.dataset
  if (kind && value !== undefined) removeExclusion(kind, value)
})

$('dir-list').addEventListener('click', (event) => {
  const target = event.target
  if (!(target instanceof HTMLButtonElement)) return
  const { kind, value } = target.dataset
  if (kind && value !== undefined) removeExclusion(kind, value)
})

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeDrawer()
})

/* ---------------- 初始化 ---------------- */

updateScanButton()
renderDirs()
renderExclusions()
updateStepbar()
void checkHealth()
void loadRules()
void loadModelConfig()
