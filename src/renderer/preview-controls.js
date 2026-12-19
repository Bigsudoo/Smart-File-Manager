function evidenceLine(item, terms) {
  const line = el('div', 'reason-line')
  const text = [item.keywords?.join('、'), item.snippet || item.reason].filter(Boolean).join(' · ').normalize('NFKC')
  const lower = text.toLowerCase()
  const hits = []
  for (const { text: word, parts } of terms) {
    for (const part of lower.includes(word) ? [word] : parts) {
      const start = lower.indexOf(part)
      if (start >= 0) hits.push([start, start + part.length])
    }
  }
  let offset = 0
  for (const [start, end] of hits.sort((a, b) => a[0] - b[0])) {
    if (start < offset) continue
    line.append(text.slice(offset, start), el('mark', undefined, text.slice(start, end)))
    offset = end
  }
  line.append(text.slice(offset))
  return line
}

function updateExplorer() {
  const organize = state.page === 'organize'
  const active = organize && state.step === 3
  $('explorer').hidden = !active
  $('result-explorer').hidden = !organize || state.step !== 4
  $('result-categories').hidden = !organize || state.step !== 4
}

function resetFolderSearch() {
  state.folderTrail = []
  $('folder-query').value = ''
}

function renderLocation(categories) {
  const root = state.sourceRoot ?? state.previewScopeRoots[0] ?? '全部文件'
  const crumbs = $('breadcrumbs')
  crumbs.replaceChildren()
  function add(label, path, depth) {
    if (crumbs.childElementCount) crumbs.append(el('span', undefined, '›'))
    const button = el('button', undefined, label)
    button.title = path
    button.onclick = () => {
      if (depth < 0) state.category = null
      state.folderTrail = state.folderTrail.slice(0, Math.max(0, depth))
      $('folder-query').value = ''
      renderPreview()
      window.scrollTo(0, 0)
    }
    crumbs.append(button)
  }
  const leaf = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path
  add(leaf(root), root, -1)
  let group = categories.get(state.category)
  if (group) add(leaf(group.label), group.path, 0)
  let depth = 0
  for (const key of state.folderTrail) {
    const child = group?.children.get(key)
    if (!child) break
    group = child
    add(child.label, child.path, ++depth)
  }
  state.folderTrail.length = depth
  $('folder-query').placeholder = '在“' + leaf(group?.label ?? root) + '”中搜索'
  crumbs.scrollLeft = crumbs.scrollWidth
}

function enterFolder(group) {
  const trail = []
  function find(parent) {
    for (const child of parent.children.values()) {
      trail.push(child.key)
      if (child.key === group.key || find(child)) return true
      trail.pop()
    }
    return false
  }
  if (!state.categoryTree || !find(state.categoryTree)) return
  state.folderTrail = trail
  $('folder-query').value = ''
  renderPreview()
  window.scrollTo(0, 0)
}

function nameSuggestions(items) {
  if (!state.suggestNamesFromContent || state.taskStatus !== 'ready') return []
  const suggestions = []
  for (const item of items) {
    const stem = suggestedStem(item, state.automaticTargets?.get(item.id))
    if (stem) suggestions.push({ item, stem, selected: true })
  }
  return suggestions
}

function reviewNames(members, manual = false, collision = false) {
  if (state.busy) return
  const drafts = manual ? members.map(item => {
    const name = item.targetPath.split(/[\\/]/).pop()
    const dot = name.lastIndexOf('.')
    return { item, stem: dot > 0 ? name.slice(0, dot) : name, selected: !collision }
  }) : nameSuggestions(members ?? reviewItems())
  if (!drafts.length) return
  const taskId = state.taskId
  const visible = new Set((members ?? state.visibleItems).map((item) => item.id))
  const local = drafts.filter(({ item }) => visible.has(item.id))
  const dialog = $('name-dialog')
  dialog.returnValue = ''
  const title = manual ? '修改文件名' : '根据正文建议文件名'
  dialog.setAttribute('aria-label', title)
  dialog.querySelector('h2').textContent = title
  dialog.querySelector('p').textContent = '可逐项编辑勾选的文件名，扩展名固定。保存只更新预览，确认执行前不会改动文件。'
  if (collision) dialog.querySelector('p').textContent = '按原目录区分同名文件，修改哪份就自动勾选哪份。未修改的文件保留当前预览名称。仅本次可整理的文件支持改名。'
  const host = $('name-list')
  const scope = $('name-scope')
  const apply = $('name-apply')
  const status = $('name-status')
  const size = 40
  let page = 0
  let saving = false
  let list = local.length ? local : drafts
  scope.replaceChildren(new Option('当前列表（' + local.length + '）', 'local'),
    new Option('当前来源目录（' + drafts.length + '）', 'task'))
  scope.value = local.length ? 'local' : 'task'
  scope.hidden = local.length === drafts.length
  scope.options[0].disabled = !local.length
  function update() {
    const count = list.filter((draft) => draft.selected).length
    status.textContent = (list === local ? '当前列表' : '当前来源目录') + '已选 ' + count + ' / ' + list.length + ' 项，仅更新预览'
    apply.textContent = (manual ? '保存所选（' : '采纳所选（') + count + '）'
    apply.disabled = !count
    $('name-prev').disabled = !page
    $('name-next').disabled = (page + 1) * size >= list.length
    $('name-page').textContent = (page + 1) + ' / ' + Math.ceil(list.length / size)
  }
  function render() {
    const header = movementHeader(false)
    header.className = 'name-pair movement-header'
    header.children[1].textContent = manual ? '新文件名' : '建议文件名（可编辑）'
    header.prepend(el('span'))
    host.replaceChildren(header)
    for (const draft of list.slice(page * size, (page + 1) * size)) {
      const { item } = draft
      const card = el('div', 'rename-entry')
      const pair = el('div', 'name-pair')
      const check = el('input')
      check.type = 'checkbox'
      check.checked = draft.selected
      check.setAttribute('aria-label', '采纳 ' + item.fileName)
      check.onchange = () => { draft.selected = check.checked; update() }
      const input = el('input')
      input.type = 'text'
      input.value = draft.stem
      input.setAttribute('aria-label', item.fromPath + ' 的新名称')
      input.oninput = () => {
        draft.stem = input.value
        check.checked = draft.selected = true
        update()
      }
      const leaf = item.fromPath.split(/[\\/]/).pop()
      const ext = leaf.lastIndexOf('.') > 0 ? leaf.slice(leaf.lastIndexOf('.')) : ''
      input.onchange = () => {
        if (ext && input.value.toLowerCase().endsWith(ext.toLowerCase())) {
          draft.stem = input.value = input.value.slice(0, -ext.length)
        }
      }
      input.maxLength = 255 - ext.length
      const edit = el('label')
      edit.append(input, el('span', 'hint', ext))
      const open = el('button', 'btn btn-sm', '打开文件')
      open.setAttribute('aria-label', '打开文件 ' + item.fromPath)
      const errorText = el('div', 'hint')
      errorText.setAttribute('role', 'status')
      open.onclick = async () => {
        if (saving || taskId !== state.taskId) return
        open.disabled = true
        errorText.textContent = ''
        try {
          await invoke('POST /v1/tasks/' + taskId + '/proposals/' + item.id + '/open')
        } catch (error) {
          errorText.textContent = error.message
        } finally {
          open.disabled = saving
        }
      }
      pair.append(check, movementLine(item.fromPath, item.targetPath, state.previewScopeRoots), edit, open)
      const detail = el('details')
      detail.append(el('summary', '', '完整路径与正文片段'), el('div', 'path-line', item.fromPath),
        el('p', '', item.snippet || '未提取到正文片段。'))
      card.append(pair, errorText, detail)
      host.append(card)
    }
    host.scrollTop = 0
    update()
  }
  scope.onchange = () => {
    list = scope.value === 'local' ? local : drafts
    page = 0
    render()
  }
  $('name-prev').onclick = () => { page--; render() }
  $('name-next').onclick = () => { page++; render() }
  for (const id of ['name-all', 'name-none']) {
    $(id).onclick = () => {
      for (const draft of list) draft.selected = id === 'name-all'
      render()
    }
  }
  dialog.oncancel = (event) => { if (saving) event.preventDefault() }
  apply.onclick = async () => {
    if (saving || state.busy || taskId !== state.taskId) return
    const selected = list.filter((draft) => draft.selected)
    const invalid = selected.find((draft) => !draft.stem.trim() || /[<>:"/\\|?*]/u.test(draft.stem))
    if (invalid) {
      page = Math.floor(list.indexOf(invalid) / size)
      render()
      host.querySelectorAll('input[type=text]')[list.indexOf(invalid) % size].focus()
      status.textContent = '请填写有效的文件名，不能包含路径或非法字符。'
      return
    }
    if (collision) {
      const targets = new Set()
      for (const { item, stem, selected } of list) {
        const path = item.targetPath
        const leaf = path.split(/[\\/]/).pop()
        const ext = leaf.lastIndexOf('.') > 0 ? leaf.slice(leaf.lastIndexOf('.')) : ''
        const target = previewPathKey((selected ? path.slice(0, -leaf.length) + stem.trim() + ext : path).replaceAll('\\', '/'))
        if (targets.has(target)) {
          status.textContent = '同一目录仍有重名，请为文件填写不同的名称。'
          return
        }
        targets.add(target)
      }
    }
    saving = state.busy = true
    updatePreviewToolbar()
    for (const control of dialog.querySelectorAll('button, input, select')) control.disabled = true
    let applied = 0
    const rejected = []
    let errorText = ''
    try {
      for (let offset = 0; offset < selected.length; offset += 500) {
        const operations = selected.slice(offset, offset + 500).map(({ item, stem }) => ({
          op: 'renameFile', proposalIds: [item.id], fileStem: stem.trim(),
        }))
        status.textContent = '正在更新第 ' + (offset + 1) + ' 至 ' + (offset + operations.length) + ' 项，共 ' + selected.length + ' 项'
        const result = await invoke(`PATCH /v1/tasks/${taskId}/proposals`, { operations })
        applied += result.applied
        rejected.push(...(result.rejected ?? []))
      }
    } catch (error) {
      errorText = '提交中断：' + error.message
    }
    try {
      await loadPreview(taskId)
    } catch (error) {
      errorText += ' 预览更新失败，请刷新后核对：' + error.message
    } finally {
      saving = state.busy = false
      for (const control of dialog.querySelectorAll('button, input, select')) control.disabled = false
      dialog.close('updated')
      updatePreviewToolbar()
    }
    const errors = rejected.slice(0, 3).map((issue) => {
      const name = selected.find((draft) => draft.item.id === issue.proposalId)?.item.fileName
      return name + '（' + issue.code + '）' + issue.message
    })
    setStatus(['已更新 ' + applied + ' 个文件名建议，尚未移动文件。', rejected.length ?
      rejected.length + ' 项未采纳：' + errors.join('；') : '', errorText].join(' '))
  }
  dialog.onclose = () => {
    host.replaceChildren()
    for (const control of dialog.querySelectorAll('button:not([data-close]), select')) control.onclick = null
    scope.onchange = dialog.oncancel = dialog.onclose = null
  }
  render()
  dialog.showModal()
}

// 自动避让的目标仍只是建议。用户可以接受该名称或跳过，不覆盖已有文件。
function reviewItems() {
  if (state.previewScopeRoots.length < 2) return state.proposals
  return sourceBuckets(state.proposals).get(state.sourceRoot) ?? []
}

function pendingCollisions(items = reviewItems()) {
  if (!state.conflicts.length) return []
  const proposals = new Map(items.map((item) => [item.id, item]))
  return state.conflicts.filter((row) => {
    if (!proposals.has(row.proposalId)) return false
    if (!row.resolved) return true
    const item = proposals.get(row.proposalId)
    return row.strategy === 'keepBoth' && item?.status === 'pending' &&
      item.targetPath === row.targetPath && !state.reviewedConflicts.has(row.id)
  })
}

function renderReviews(items = reviewItems()) {
  const collisions = pendingCollisions(items)
  const names = nameSuggestions(items)
  const conflictIds = new Set(state.conflicts.map(row => row.proposalId))
  state.relatedNames = relatedNames(items.filter(item => !conflictIds.has(item.id)), names)
  const review = $('review-conflicts')
  review.hidden = state.taskStatus !== 'ready' || (!collisions.length && !state.relatedNames.length)
  review.classList.toggle('btn-danger', collisions.length > 0)
  const optional = state.relatedNames.length
  review.textContent = '同名检查 · 目标冲突 ' + collisions.length + ' 项 · 可选核对 ' + optional + ' 组'
  $('review-names').hidden = !names.length || state.taskStatus !== 'ready'
  $('review-names').textContent = '批量采纳改名（' + names.length + '）'
  $('review-tools').hidden = $('review-names').hidden && review.hidden
}

const collisionDrafts = new Map()
const collisionGroupDrafts = new Map()
const CONFLICT_GROUP_MIN = 3

function conflictGroupKey(path) {
  return previewPathKey(path.replaceAll('\\', '/'))
}

function conflictGroupLabel(index) {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1)
}

// 三份及以上同名文件共享一个目标路径时合并成一张处理清单；无法安全归组时退回逐条处理。
function buildConflictGroups(rows) {
  const items = reviewItems()
  const visible = new Map(items.map((item) => [item.id, item]))
  const active = state.proposals.filter((item) => item && !item.attempted &&
    ['pending', 'confirmed', 'conflict'].includes(item.status))
  const byTarget = new Map()
  for (const row of rows) {
    if (row.resolved) continue
    const target = row.originalTargetPath || row.targetPath
    const key = conflictGroupKey(target)
    let group = byTarget.get(key)
    if (!group) {
      group = { key, targetPath: target, fileName: row.fileName, rows: [], existing: null, memberMap: new Map(), invalid: false }
      byTarget.set(key, group)
    }
    group.rows.push(row)
    if (!group.existing && row.existing) group.existing = row.existing
  }
  const groups = []
  for (const group of byTarget.values()) {
    for (const row of group.rows) {
      const item = visible.get(row.proposalId)
      if (!item || item.attempted || !['pending', 'confirmed', 'conflict'].includes(item.status)) {
        group.invalid = true
        continue
      }
      group.memberMap.set(item.id, item)
    }
    for (const item of items) {
      if (!item || item.attempted || !['pending', 'confirmed'].includes(item.status)) continue
      if (conflictGroupKey(item.targetPath) === group.key) group.memberMap.set(item.id, item)
    }
    group.reserved = active.filter((item) => !visible.has(item.id) &&
      conflictGroupKey(item.targetPath) === group.key).map((item) => item.fromPath)
    group.members = [...group.memberMap.values()].sort((a, b) => a.fromPath.localeCompare(b.fromPath, 'zh-CN'))
    group.total = group.members.length + group.reserved.length + (group.existing ? 1 : 0)
    const conflictIds = new Set(group.rows.map((row) => row.proposalId))
    const ownerlessPair = group.members.length === 2 && group.reserved.length === 0 &&
      group.members.every((item) => conflictIds.has(item.id))
    group.grouped = !group.invalid && group.rows.length > 0 &&
      (group.total >= CONFLICT_GROUP_MIN || ownerlessPair)
    groups.push(group)
  }
  return groups
}

function ensureConflictGroupDraft(group) {
  let draft = collisionGroupDrafts.get(group.key)
  if (!draft) {
    draft = { checked: true, winnerId: null, actions: new Map() }
    collisionGroupDrafts.set(group.key, draft)
  }
  draft.canKeep = !group.existing && group.reserved.length === 0
  const ids = new Set(group.members.map((item) => item.id))
  if (!draft.canKeep) draft.winnerId = null
  else if (!draft.winnerId || !ids.has(draft.winnerId)) {
    draft.winnerId = group.members.find((item) => ['pending', 'confirmed'].includes(item.status))?.id ??
      group.members[0]?.id ?? null
  }
  for (const item of group.members) {
    if (!['stay', 'rename'].includes(draft.actions.get(item.id))) draft.actions.set(item.id, 'stay')
  }
  for (const id of [...draft.actions.keys()]) if (!ids.has(id)) draft.actions.delete(id)
  return draft
}

// 处理清单和对比预览共用同一套组内选择控件，修改任一处的草稿都会同步。
function renderConflictGroupControl(group, draft, changed, options = {}) {
  const host = el('div', 'name-group-list')
  const syncers = []
  const notice = group.existing
    ? '目标位置已有同名文件（不在本次整理清单），不会移动或覆盖；请为每份文件选择留在原地或重命名后放入。'
    : group.reserved.length
      ? '目标位置由其他来源目录的同名文件占用，本清单中的文件请选择留在原地或重命名后放入。'
      : '同一名称只能有一份保留原名放入目标目录；其余文件留在原地，或重命名后一起放入。'
  host.append(el('div', 'hint group-notice', notice))
  group.members.forEach((item, index) => {
    const row = el('div', 'name-group-member')
    const label = conflictGroupLabel(index)
    const pick = el('label', 'group-pick')
    const radio = el('input')
    radio.type = 'radio'
    radio.name = 'group-winner-' + group.key + '-' + (options.scope || 'list')
    radio.setAttribute('aria-label', label + ' 用原名放入目标目录')
    radio.checked = draft.winnerId === item.id
    radio.disabled = !draft.canKeep
    radio.onchange = () => {
      if (!draft.canKeep) return
      draft.winnerId = item.id
      draft.actions.set(item.id, 'stay')
      draft.checked = true
      changed?.()
    }
    pick.append(radio, el('span', 'group-letter', label), el('span', '', '用原名放入目标目录'))
    const select = el('select')
    select.setAttribute('aria-label', label + ' 的处理方式')
    select.add(new Option('留在原地', 'stay'))
    select.add(new Option('重命名后放入（自动编号）', 'rename'))
    select.value = draft.actions.get(item.id) || 'stay'
    select.onchange = () => {
      draft.actions.set(item.id, select.value)
      draft.checked = true
      changed?.()
    }
    row.append(pick, select)
    if (options.rename) {
      const button = el('button', 'btn btn-sm rename-group', '自定义重命名')
      button.setAttribute('aria-label', '自定义重命名 ' + item.fromPath)
      button.onclick = () => options.rename(item)
      row.append(button)
    }
    const path = el('div', 'path-line')
    path.textContent = label + ' · ' + item.fromPath
    row.append(path)
    syncers.push(() => {
      radio.checked = draft.winnerId === item.id
      radio.disabled = !draft.canKeep
      select.value = draft.winnerId === item.id ? 'stay' : draft.actions.get(item.id) || 'stay'
      select.disabled = draft.winnerId === item.id
      row.classList.toggle('is-winner', draft.winnerId === item.id)
    })
    host.append(row)
  })
  const sync = () => syncers.forEach((fn) => fn())
  sync()
  return { node: host, sync }
}

function renameConflictMember(item) {
  const dialog = $('name-dialog')
  dialog.addEventListener('close', () => {
    if (!state.busy && !$('collision-tools').closest('.page').hidden) refreshRelatedReview()
  }, { once: true })
  reviewNames([item], true, true)
}

function groupEntries(group, draft) {
  return group.members.map((item) => ({
    proposalId: item.id,
    action: draft.winnerId === item.id ? 'keep' : (draft.actions.get(item.id) === 'rename' ? 'rename' : 'stay'),
  }))
}

// 每行只与占用原目标的文件配对。对比面板切换左右顺序不会改变选择。
function stayChoice(row, draft, peer, changed) {
  const box = el('div', 'stay-choice')
  const select = el('select')
  if (row.existing) {
    const target = row.originalTargetPath || row.targetPath
    if (!['stay', 'rename'].includes(draft.mover)) draft.mover = 'stay'
    select.setAttribute('aria-label', '选择哪份文件留在原地，当前文件是否移入')
    select.add(new Option('两份都留在原地（当前文件不移入该目录）', 'stay'))
    select.add(new Option('目标已有文件留在原地，当前文件自动重命名后移入', 'rename'))
    select.value = draft.mover
    select.onchange = () => {
      draft.mover = select.value
      changed?.()
    }
    box.append(el('div', '', '当前文件 A · ' + row.fromPath),
      el('div', '', '目标已有文件 B · ' + target), select,
      el('div', 'hint', '目标位置已有同名文件，且不在本次整理清单中，当前任务不能移动它。可以让当前文件重命名后移入，或者两份都留在原地。'))
    return box
  }
  if (!peer) {
    box.textContent = '未找到同组的另一份文件，当前文件将留在原地。'
    return box
  }
  if (!['peer', 'incoming', 'neither'].includes(draft.mover)) draft.mover = 'peer'
  select.setAttribute('aria-label', '选择哪份文件放入目标目录，另一份留在原地')
  select.add(new Option('B 放入目标目录，A 留在原地', 'peer'))
  select.add(new Option('A 放入目标目录，B 留在原地', 'incoming'))
  select.add(new Option('两份都留在原地', 'neither'))
  select.value = draft.mover
  select.onchange = () => {
    draft.mover = select.value
    changed?.()
  }
  box.append(el('div','','A · ' + row.fromPath), el('div','','B · ' + peer.fromPath), select)
  return box
}

function openNameReview() {
  if (state.busy || state.taskStatus !== 'ready') return
  showPage('collisions')
  renderCollisions(pendingCollisions())
}

// 同一建议可能同时命中原名和建议名。按建议 ID 同步勾选，独立于整理预览的执行选择。
function relatedEditor() {
  const all = $('related-all')
  const move = $('related-move')
  const rename = $('related-rename')
  const entries = new Map()
  const selected = new Map()
  const update = () => {
    all.checked = selected.size === entries.size
    all.indeterminate = selected.size > 0 && !all.checked
    $('related-count').textContent = '已选 ' + selected.size + ' / ' + entries.size + ' 个文件'
    move.disabled = rename.disabled = !selected.size
  }
  function select(item, checked) {
    if (checked) selected.set(item.id, item)
    else selected.delete(item.id)
    for (const check of entries.get(item.id).checks) check.checked = checked
  }
  all.checked = all.indeterminate = false
  all.onchange = () => {
    for (const { item } of entries.values()) select(item, all.checked)
    update()
  }
  rename.onclick = () => reviewNames([...selected.values()], true)
  move.onclick = () => moveReviewedItems([...selected.values()])
  return (card, item) => {
    const row = el('div', 'name-check-row related-file')
    const check = el('input')
    check.type = 'checkbox'
    check.setAttribute('aria-label', '选择 ' + item.fromPath)
    if (!entries.has(item.id)) entries.set(item.id, { item, checks: [] })
    entries.get(item.id).checks.push(check)
    check.onchange = () => { select(item, check.checked); update() }
    const label = el('label')
    label.append(check, movementLine(item.fromPath, item.targetPath, state.previewScopeRoots))
    const edit = el('button', 'btn btn-sm', '改名')
    edit.onclick = () => reviewNames([item], true)
    row.append(label, edit)
    card.append(row)
    update()
  }
}

async function moveReviewedItems(items) {
  if (!items.length || state.busy) return
  const operation = await askTargetDirectory(items, targetDirectory(items[0].targetPath))
  if (!operation || state.busy) return false
  const page = $('collision-tools').closest('.page')
  state.busy = page.inert = $('nav').inert = true
  try {
    const result = await patchProposals([operation])
    if (result) refreshRelatedReview()
    else $('collision-status').textContent = $('status').textContent
    return true
  } finally {
    state.busy = page.inert = $('nav').inert = false
    updatePreviewToolbar()
  }
}

function refreshRelatedReview() {
  if ($('review-conflicts').hidden) showPage('organize')
  else {
    const optional = !$('related-tools').hidden
    const rows = pendingCollisions()
    if (!optional && !rows.length) showPage('organize')
    else renderCollisions(optional && state.relatedNames.length ? [] : rows)
    $('collision-status').textContent = $('status').textContent
  }
}

function renderCollisions(rows) {
  const host = $('conflict-list')
  host.replaceChildren()
  const apply = $('apply-conflicts')
  const all = $('collision-all')
  const move = $('collision-move')
  const policy = $('collision-policy')
  const status = $('collision-status')
  const back = $('collision-back')
  status.textContent = policy.value = ''
  const pending = pendingCollisions()
  const conflictsTab = $('collision-tab')
  const optionalTab = $('related-tab')
  conflictsTab.textContent = '目标冲突（' + pending.length + ' 项）'
  optionalTab.textContent = '其他同名 · 可选核对（' + state.relatedNames.length + ' 组）'
  conflictsTab.disabled = !pending.length
  optionalTab.disabled = !state.relatedNames.length
  conflictsTab.setAttribute('aria-pressed', String(Boolean(rows.length)))
  optionalTab.setAttribute('aria-pressed', String(!rows.length))
  conflictsTab.onclick = () => { if (!rows.length) renderCollisions(pendingCollisions()) }
  optionalTab.onclick = () => { if (rows.length) renderCollisions([]) }
  $('collision-title').textContent = state.sourceRoot || state.previewScopeRoots[0] || '同名检查'
  const header = movementHeader(false)
  header.className = 'name-check-row movement-header'
  header.children[1].remove()
  header.prepend(el('span'))
  header.classList.toggle('with-policy', Boolean(rows.length))
  $('collision-columns').replaceChildren(header)
  for (const control of [all.parentElement, $('collision-count'), move, policy, apply]) control.hidden = !rows.length
  $('related-tools').hidden = Boolean(rows.length)
  const relatedHost = $('related-names')
  relatedHost.replaceChildren()
  const drafts = nameSuggestions(reviewItems())
  const stems = new Map(drafts.map(({ item, stem }) => [item.id, stem]))
  if (!rows.length) {
    const related = state.relatedNames
    const addMember = relatedEditor()
    const details = el('div')
    for (const { labels, members } of related) {
      const card = el('div', 'name-group')
      const first = members[0]
      const compare = el('button', 'btn btn-sm btn-primary', '对比预览')
      compare.onclick = () => compareConflict({ fromPath:first.fromPath, proposalId:first.id, incoming:first }, [], members)
      const head = el('div', 'row')
      head.append(el('strong', '', labels.join(' → ')), compare)
      if (members.some(item => stems.has(item.id))) {
        const adopt = el('button', 'btn btn-sm', '采纳或修改建议名')
        adopt.onclick = () => reviewNames(members)
        head.append(adopt)
      }
      card.append(head)
      for (const item of members) addMember(card, item)
      details.append(card)
    }
    relatedHost.append(details)
    back.onclick = () => showPage('organize')
    return
  }
  const choices = []
  const pathKey = path => previewPathKey(path.replaceAll('\\','/'))
  const occupants = new Map(reviewItems().filter(item => !item.attempted && ['pending','confirmed'].includes(item.status))
    .map(item => [pathKey(item.targetPath), item]))
  const groups = buildConflictGroups(rows)
  const groupByRow = new Map()
  for (const group of groups) {
    if (!group.grouped) continue
    for (const row of group.rows) groupByRow.set(row.id, group)
  }
  function update() {
    const selected = choices.filter(c => c.draft.checked)
    all.checked = selected.length === choices.length
    all.indeterminate = selected.length > 0 && !all.checked
    const files = selected.reduce((sum, c) => sum + (c.kind === 'group' ? c.group.members.length : 1), 0)
    $('collision-count').textContent = '已选 ' + files + ' 项'
    move.disabled = policy.disabled = !selected.length
    apply.disabled = !choices.some(c => c.draft.checked && (c.kind === 'group' || c.draft.strategy))
  }
  const renderedGroups = new Set()
  for (const row of rows) {
    const group = groupByRow.get(row.id)
    if (group) {
      if (renderedGroups.has(group.key)) continue
      renderedGroups.add(group.key)
      const draft = ensureConflictGroupDraft(group)
      const card = el('div', 'name-check-row with-policy name-conflict-group')
      const check = el('input')
      check.type = 'checkbox'
      check.setAttribute('aria-label', '选择同名组 ' + group.fileName + '（' + group.total + ' 份）')
      check.checked = draft.checked
      check.onchange = () => { draft.checked = check.checked; update() }
      const main = el('div', 'name-group-main')
      const head = el('div', 'name-group-head')
      const targetLabel = movementDirectories(group.members[0]?.fromPath || row.fromPath,
        group.targetPath, state.previewScopeRoots)[1]
      head.append(el('strong', '', group.fileName), el('span', 'hint',
        '共 ' + group.total + ' 份同名文件 → ' + targetLabel))
      main.append(head)
      if (group.existing) {
        const existingLine = el('div', 'path-line', '目标已有文件 · ' + group.targetPath)
        existingLine.title = group.targetPath
        main.append(existingLine)
      }
      const control = renderConflictGroupControl(group, draft, () => { control.sync(); update() }, {
        scope: 'list', rename: renameConflictMember,
      })
      draft.sync = () => { check.checked = draft.checked; control.sync(); update() }
      main.append(control.node)
      const controls = el('div', 'row')
      const compare = el('button', 'btn btn-sm btn-primary', '对比预览')
      compare.onclick = () => compareConflict(group.rows[0], rows, [], [0, 1], group)
      controls.append(compare,
        el('span', 'hint', '同组 ' + group.members.length + ' 份文件都在这一张清单里：可对比预览后选择最终放入目标目录的一份，或重命名其余文件。'))
      card.append(check, main, controls)
      choices.push({
        kind: 'group', group, draft, check,
        applyPolicy(value) {
          for (const item of group.members) {
            if (draft.winnerId === item.id) continue
            draft.actions.set(item.id, value === 'keepBoth' ? 'rename' : 'stay')
          }
          control.sync()
        },
      })
      host.append(card)
      continue
    }
    const draft = collisionDrafts.get(row.id) || {
      checked:true,
      strategy:row.resolved || state.conflictPolicy === 'rename' ? 'keepBoth' : 'skipFile',
    }
    const original = row.originalTargetPath || row.targetPath
    const occupant = !row.existing && occupants.get(pathKey(original))
    const peer = occupant && occupant.id !== row.proposalId ? occupant : null
    if (row.existing) {
      if (!['stay', 'rename'].includes(draft.mover)) draft.mover = 'stay'
      draft.peer = null
    } else {
      if (!['peer', 'incoming', 'neither'].includes(draft.mover) || draft.peer?.id !== peer?.id) draft.mover = 'peer'
      draft.peer = peer
    }
    collisionDrafts.set(row.id, draft)
    const card = el('div', 'name-check-row with-policy')
    const check = el('input')
    check.type = 'checkbox'
    check.setAttribute('aria-label','选择 ' + row.fromPath)
    check.checked = draft.checked
    check.onchange = () => { draft.checked = check.checked; update() }
    const compare = el('button','btn btn-sm btn-primary','对比预览')
    compare.onclick = () => compareConflict(row, rows)
    const route = movementLine(row.fromPath, row.originalTargetPath || row.targetPath, state.previewScopeRoots)
    const controls = el('div','row')
    const select = el('select')
    select.setAttribute('aria-label',row.fileName + ' 的处理方式')
    select.add(new Option('保留并留在原地','skipFile'))
    select.add(new Option('保留两份并改名','keepBoth'))
    select.value = draft.strategy
    const edit = el('button','btn btn-sm rename-group','自定义重命名')
    const hint = el('span','hint',row.resolved ? '建议名 ' + row.targetPath.split(/[\\/]/).pop() : '默认保留一份原名，其余自动编号')
    const stay = stayChoice(row, draft, peer, () => draft.syncStay?.())
    function refreshEdit() {
      edit.hidden = draft.strategy !== 'keepBoth' &&
        !(draft.strategy === 'skipFile' && row.existing && draft.mover === 'rename')
    }
    draft.syncStay = () => {
      const picker = stay.querySelector('select')
      if (picker) picker.value = draft.mover
      draft.checked = check.checked = true
      refreshEdit()
      update()
    }
    stay.addEventListener('change', draft.syncStay)
    function refresh() {
      stay.hidden = select.value !== 'skipFile'
      draft.strategy = select.value
      hint.hidden = draft.strategy !== 'keepBoth'
      refreshEdit()
    }
    edit.onclick = () => {
      if (draft.strategy === 'skipFile') {
        const current = reviewItems().find(item => item.id === row.proposalId)
        if (!current) return
        $('name-dialog').addEventListener('close', () => {
          if (!state.busy && !$('collision-tools').closest('.page').hidden) refreshRelatedReview()
        }, { once: true })
        reviewNames([current], true, true)
        return
      }
      const members = conflictPeers(row, rows).map(peer => peer.item)
        .filter(item => item && !item.attempted && item.status !== 'excluded')
      reviewNames(members, true, true)
    }
    select.onchange = () => { refresh(); update() }
    controls.append(compare,select,edit,hint,stay)
    card.append(check,route,controls)
    choices.push({kind:'row',row,draft,check,select,refresh})
    refresh()
    host.append(card)
  }
  all.onchange = () => {
    for (const c of choices) {
      c.draft.checked = all.checked
      c.check.checked = all.checked
    }
    update()
  }
  move.onclick = () => {
    const ids = new Set()
    for (const c of choices) {
      if (!c.draft.checked) continue
      if (c.kind === 'group') for (const item of c.group.members) ids.add(item.id)
      else ids.add(c.row.proposalId)
    }
    return moveReviewedItems(reviewItems().filter(item => ids.has(item.id)))
  }
  policy.onchange = () => {
    if (!policy.value) return
    for (const c of choices) if (c.draft.checked) {
      if (c.kind === 'group') {
        c.applyPolicy(policy.value)
        continue
      }
      c.select.value = policy.value
      if (policy.value === 'skipFile') {
        c.draft.mover = c.row.existing ? 'stay' : 'peer'
        c.draft.syncStay()
      }
      c.refresh()
    }
    policy.value = ''
    update()
  }
  back.onclick = () => showPage('organize')
  update()
  apply.onclick = async () => {
    if (state.busy) return
    const selected = choices.filter(c => c.draft.checked && (c.kind === 'group' || c.draft.strategy))
    const changesPeer = c => c.kind === 'row' && c.draft.strategy === 'skipFile' && c.draft.peer && c.draft.mover !== 'peer'
    const changes = selected.filter(changesPeer)
    if (new Set(changes.map(c => c.draft.peer.id)).size !== changes.length) {
      status.textContent = '同一份原文件被多次选择留在原地，请先单独应用一项。'
      return
    }
    selected.sort((a,b) => Number(Boolean(changesPeer(a))) - Number(Boolean(changesPeer(b))))
    const taskId = state.taskId
    const page = host.closest('.page')
    state.busy = true
    page.inert = $('nav').inert = true
    let errorText = ''
    try {
      let done = 0
      for (const choice of selected) {
        status.textContent = '正在应用 ' + (++done) + ' / ' + selected.length
        if (choice.kind === 'group') {
          const { group, draft } = choice
          await invoke('POST /v1/tasks/' + taskId + '/conflict-groups/resolve', {
            targetPath: group.targetPath,
            entries: groupEntries(group, draft),
          })
          for (const row of group.rows) {
            state.reviewedConflicts.add(row.id)
            collisionDrafts.delete(row.id)
          }
          collisionGroupDrafts.delete(group.key)
          continue
        }
        const { row, draft } = choice
        if (row.resolved && draft.strategy === 'skipFile') {
          if (row.existing) {
            if (draft.mover !== 'rename') {
              const result = await invoke('PATCH /v1/tasks/' + taskId + '/proposals',
                {operations:[{op:'exclude', proposalIds:[row.proposalId]}]})
              if (result.rejected?.length) throw new Error(result.rejected[0].message)
            }
          } else {
            const proposalIds = draft.mover === 'peer' ? [row.proposalId] :
              draft.mover === 'incoming' ? [draft.peer.id] : [row.proposalId, draft.peer.id]
            const result = await invoke('PATCH /v1/tasks/' + taskId + '/proposals',
              {operations:[{op:'exclude', proposalIds}]})
            if (result.rejected?.length) throw new Error(result.rejected[0].message)
          }
        } else if (!row.resolved) {
          const request = {strategy:draft.strategy}
          if (draft.strategy === 'skipFile') {
            if (row.existing) {
              if (draft.mover === 'rename') request.strategy = 'keepBoth'
            } else if (draft.peer && draft.mover !== 'peer') {
              request.stayPeerId = draft.peer.id
              request.moveIncoming = draft.mover === 'incoming'
            }
          }
          await invoke('POST /v1/tasks/' + taskId + '/conflicts/' + row.id, request)
        }
        state.reviewedConflicts.add(row.id)
        collisionDrafts.delete(row.id)
      }
    } catch (error) { errorText = error.message }
    try {
      await loadPreview(taskId)
      const remaining = pendingCollisions()
      if (remaining.length) {
        renderCollisions(remaining)
        status.textContent = errorText || '其余项目仍待处理。'
      } else {
        showPage('organize')
        setStatus(errorText || '同名处理完成，请核对整理建议后确认执行。')
      }
    } catch (error) { status.textContent = error.message }
    finally {
      state.busy = page.inert = $('nav').inert = false
      updatePreviewToolbar()
    }
  }
}
