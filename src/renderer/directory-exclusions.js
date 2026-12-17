/** 将系统选择结果按 Windows 路径比较去重，保留第一次添加的顺序和拼写。 */
function exclusionKey(path) {
  return path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
}

function appendExcludedDirectories(existing, selected) {
  const seen = new Set(existing.map(exclusionKey))
  const before = existing.length
  for (const path of selected) {
    const normalized = exclusionKey(path)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    existing.push(path)
  }
  return existing.length - before
}

function showExclusionChoices(parent, children) {
  const dialog = $('batch-exclusions')
  const list = $('batch-options')
  const all = $('batch-all')
  const apply = $('batch-apply')
  const existing = new Set(state.exclusions.dirs.map(exclusionKey))
  const choices = []
  $('batch-parent').textContent = parent
  list.replaceChildren()
  for (const path of children) {
    const label = el('label')
    const check = el('input')
    check.type = 'checkbox'
    check.disabled = existing.has(exclusionKey(path))
    check.checked = check.disabled
    if (!check.disabled) choices.push({ check, path })
    label.append(check, path.split(/[\\/]/).pop() + (check.disabled ? '（已排除）' : ''))
    list.append(label)
  }
  if (!children.length) list.append(el('p', 'hint', '此目录没有可选子目录。要排除它本身，请使用「添加排除目录」。'))
  function update() {
    const count = choices.filter(item => item.check.checked).length
    all.disabled = choices.length === 0
    all.checked = count > 0 && count === choices.length
    all.indeterminate = count > 0 && !all.checked
    apply.disabled = count === 0
    apply.textContent = `添加所选（${count}）`
  }
  list.onchange = update
  all.onchange = () => {
    for (const item of choices) item.check.checked = all.checked
    update()
  }
  apply.onclick = () => {
    dialog.close()
    addExcludedPaths(choices.filter(item => item.check.checked).map(item => item.path))
  }
  update()
  dialog.showModal()
}
