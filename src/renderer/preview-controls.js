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
  const active = !$('stepbar').hidden && state.step === 3
  $('explorer').hidden = !active
  $('global-search').parentElement.hidden = active || (!$('stepbar').hidden && state.step === 4)
  if (active) promptConflicts()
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
    const stem = suggestedStem(item)
    if (stem) suggestions.push({ item, stem, selected: true })
  }
  return suggestions
}

function reviewNames() {
  if (state.busy) return
  const drafts = nameSuggestions(state.proposals)
  if (!drafts.length) return
  const taskId = state.taskId
  const visible = new Set(state.visibleItems.map((item) => item.id))
  const local = drafts.filter(({ item }) => visible.has(item.id))
  const dialog = $('name-dialog')
  const host = $('name-list')
  const scope = $('name-scope')
  const apply = $('name-apply')
  const status = $('name-status')
  const size = 40
  let page = 0
  let saving = false
  let list = local.length ? local : drafts
  scope.replaceChildren(new Option('当前列表（' + local.length + '）', 'local'),
    new Option('本次任务所有目录（' + drafts.length + '）', 'task'))
  scope.value = local.length ? 'local' : 'task'
  scope.hidden = local.length === drafts.length
  scope.options[0].disabled = !local.length
  function update() {
    const count = list.filter((draft) => draft.selected).length
    status.textContent = (list === local ? '当前列表' : '整个任务') + '已选 ' + count + ' / ' + list.length + ' 项，仅更新预览'
    apply.textContent = '采纳所选（' + count + '）'
    apply.disabled = !count
    $('name-prev').disabled = !page
    $('name-next').disabled = (page + 1) * size >= list.length
    $('name-page').textContent = (page + 1) + ' / ' + Math.ceil(list.length / size)
  }
  function render() {
    host.replaceChildren()
    for (const draft of list.slice(page * size, (page + 1) * size)) {
      const { item } = draft
      const card = el('div', 'list-card')
      const pair = el('div', 'name-pair')
      const check = el('input')
      check.type = 'checkbox'
      check.checked = draft.selected
      check.setAttribute('aria-label', '采纳 ' + item.fileName)
      check.onchange = () => { draft.selected = check.checked; update() }
      const input = el('input')
      input.type = 'text'
      input.value = draft.stem
      input.setAttribute('aria-label', item.fileName + ' 的新文件名')
      input.oninput = () => {
        draft.stem = input.value
        check.checked = draft.selected = true
        update()
      }
      const ext = item.fileName.match(/\.[^.]+$/)?.[0] ?? ''
      input.onchange = () => {
        if (ext && input.value.toLowerCase().endsWith(ext.toLowerCase())) {
          draft.stem = input.value = input.value.slice(0, -ext.length)
        }
      }
      input.maxLength = 255 - ext.length
      pair.append(check, el('strong', undefined, item.fileName), el('span', undefined, '→'), input, el('span', undefined, ext))
      card.append(pair, el('div', 'path-line', item.fromPath), el('div', 'reason-line', item.snippet))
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
      dialog.close()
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
function pendingCollisions() {
  if (!state.conflicts.length) return []
  const proposals = new Map(state.proposals.map((item) => [item.id, item]))
  return state.conflicts.filter((row) => {
    if (!row.resolved) return true
    const item = proposals.get(row.proposalId)
    return row.strategy === 'keepBoth' && item?.status === 'pending' &&
      item.targetPath === row.targetPath && !state.reviewedConflicts.has(row.id)
  })
}

function renderReviews() {
  const collisions = pendingCollisions()
  const names = nameSuggestions(state.proposals)
  $('review-conflicts').hidden = !collisions.length || state.taskStatus !== 'ready'
  $('review-conflicts').textContent = '处理同名文件（' + collisions.length + '）'
  $('review-names').hidden = !names.length || state.taskStatus !== 'ready'
  $('review-names').textContent = '批量采纳改名（' + names.length + '）'
  promptConflicts()
}

function promptConflicts(force = false) {
  if (state.step !== 3 || $('stepbar').hidden || state.taskStatus !== 'ready' ||
      document.querySelector('dialog[open], .modal:not([hidden])')) return
  const rows = pendingCollisions()
  if (!rows.length || (!force && rows.every((row) => state.notifiedConflicts.has(row.id)))) return
  const dialog = $('conflict-dialog')
  const host = $('conflict-list')
  host.replaceChildren()
  const choices = []
  $('collision-title').textContent = '发现 ' + rows.length + ' 个同名文件'
  for (const row of rows) {
    state.notifiedConflicts.add(row.id)
    const card = el('div', 'list-card')
    const select = el('select')
    select.setAttribute('aria-label', row.fileName + ' 的处理方式')
    select.add(new Option('稍后决定', ''))
    select.add(new Option('跳过，留在原处', 'skipFile'))
    select.add(new Option('保留两份并改名', 'keepBoth'))
    select.value = row.resolved || state.conflictPolicy === 'rename' ? 'keepBoth'
      : state.conflictPolicy === 'skip' ? 'skipFile' : ''
    card.append(el('strong', undefined, row.fileName), el('div', 'path-line', row.fromPath),
      el('div', 'path-line', (row.resolved ? '已建议改为 ' : '冲突位置 ') + row.targetPath), select)
    const compare = el('button', 'btn btn-sm', '对比预览')
    compare.onclick = () => compareConflict(row, rows)
    const actions = el('div', 'row')
    actions.append(select, compare)
    card.append(actions)
    choices.push({ row, select })
    host.append(card)
  }
  const apply = $('apply-conflicts')
  apply.onclick = async () => {
    apply.disabled = true
    const taskId = state.taskId
    state.busy = true
    updatePreviewToolbar()
    dialog.close()
    try {
      const exclude = []
      for (const { row, select } of choices) {
        const strategy = select.value
        if (!strategy) continue
        if (!row.resolved) await invoke(`POST /v1/tasks/${taskId}/conflicts/${row.id}`, { strategy })
        else if (strategy === 'skipFile') exclude.push(row.proposalId)
        state.reviewedConflicts.add(row.id)
      }
      if (exclude.length) {
        const result = await invoke(`PATCH /v1/tasks/${taskId}/proposals`, { operations: [{ op: 'exclude', proposalIds: exclude }] })
        if (result.rejected?.length) throw new Error(result.rejected[0].message)
      }
      setStatus('已更新同名文件处理方式，请核对预览。')
    } catch (error) {
      setStatus('处理同名文件失败：' + error.message)
    } finally {
      try { await loadPreview(taskId) } catch (error) { setStatus(error.message) }
      state.busy = false
      apply.disabled = false
      updatePreviewToolbar()
    }
  }
  dialog.showModal()
}
