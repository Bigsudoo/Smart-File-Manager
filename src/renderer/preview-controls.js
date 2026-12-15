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

function nameSuggestions() {
  const suggestions = []
  for (const item of state.visibleItems) {
    const stem = suggestedStem(item)
    if (stem) suggestions.push({ item, stem })
  }
  return suggestions
}

function reviewNames() {
  const dialog = $('name-dialog')
  const host = $('name-list')
  host.replaceChildren()
  for (const { item, stem } of nameSuggestions()) {
    const card = el('div', 'list-card')
    const ext = item.fileName.match(/\.[^.]+$/)?.[0] ?? ''
    const apply = el('button', 'btn btn-sm btn-primary', '采纳此名称')
    card.append(el('strong', undefined, item.fileName + ' → ' + stem + ext),
      el('div', 'path-line', item.fromPath), el('p', undefined, item.snippet), apply)
    apply.onclick = async () => {
      apply.disabled = true
      const result = await patchProposals([{ op: 'renameFile', proposalIds: [item.id], fileStem: stem }])
      if (result?.applied) {
        card.remove()
        if (!host.childElementCount || pendingCollisions().length) dialog.close()
      } else {
        apply.disabled = false
        card.append(el('p', undefined, $('status').textContent))
      }
    }
    host.append(card)
  }
  if (host.childElementCount) dialog.showModal()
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
  const names = nameSuggestions()
  $('review-conflicts').hidden = !collisions.length || state.taskStatus !== 'ready'
  $('review-conflicts').textContent = '处理同名文件（' + collisions.length + '）'
  $('review-names').hidden = !names.length || state.taskStatus !== 'ready'
  $('review-names').textContent = '正文改名建议（' + names.length + '）'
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
