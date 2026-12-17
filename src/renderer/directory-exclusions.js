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

// 仅缓存本轮系统选择器返回的一级目录，不接受手输路径。
const exclusionChildren = new Map()

function rememberChildren(roots, paths) {
  for (const root of roots) exclusionChildren.set(exclusionKey(root), [])
  for (const path of paths) {
    const parent = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))
    exclusionChildren.get(exclusionKey(parent))?.push(path)
  }
}

function showExclusionChoices() {
  const dialog = $('batch-exclusions')
  const list = $('batch-options')
  const all = $('batch-all')
  const apply = $('batch-apply')
  const existing = new Set(state.exclusions.dirs.map(exclusionKey))
  const choices = new Map()
  const multiple = state.dirs.length > 1
  $('batch-parent').textContent = multiple ? '点击箭头或双击目录名称展开，勾选后可一起添加。' : state.dirs[0]
  list.replaceChildren()

  function addChoice(host, path, name) {
    const key = exclusionKey(path)
    if (choices.has(key)) return choices.get(key).check
    const label = el('label')
    const check = el('input')
    check.type = 'checkbox'
    check.disabled = existing.has(key)
    check.checked = check.disabled
    label.append(check, name + (check.disabled ? '（已排除）' : ''))
    host.append(label)
    choices.set(key, { check, path })
    return check
  }

  for (const root of state.dirs) {
    const children = exclusionChildren.get(exclusionKey(root)) ?? []
    const group = el('div')
    if (multiple) {
      const head = el('div', 'exclude-root')
      const arrow = el('button', 'btn btn-sm', '▸')
      const name = el('span', '', root)
      arrow.setAttribute('aria-label', '展开或收起 ' + root)
      arrow.setAttribute('aria-expanded', 'false')
      group.hidden = true
      arrow.onclick = name.ondblclick = () => {
        group.hidden = !group.hidden
        arrow.textContent = group.hidden ? '▸' : '▾'
        arrow.setAttribute('aria-expanded', String(!group.hidden))
      }
      head.append(arrow, name)
      list.append(head)
    }
    for (const path of children) addChoice(group, path, path.split(/[\\/]/).pop())
    if (!children.length) group.append(el('p', 'hint', '没有可选的子目录。'))
    list.append(group)
  }
  const available = () => [...choices.values()].filter(item => !item.check.disabled)
  function update() {
    const items = available()
    const count = items.filter(item => item.check.checked).length
    all.disabled = items.length === 0
    all.checked = count > 0 && count === items.length
    all.indeterminate = count > 0 && !all.checked
    apply.disabled = count === 0
    apply.textContent = '添加所选（' + count + '）'
  }
  list.onchange = update
  all.onchange = () => {
    for (const item of available()) item.check.checked = all.checked
    update()
  }
  const feedback = $('batch-feedback')
  feedback.textContent = ''
  $('batch-deeper').onclick = async () => {
    try {
      const path = await pickDirectory('选择整理目录下的子目录')
      if (!path || !dialog.open) return
      const key = exclusionKey(path)
      if (!state.dirs.some(root => key.startsWith(exclusionKey(root) + '\\'))) {
        feedback.textContent = '请选择本次整理范围内的子目录。'
        return
      }
      const check = addChoice(list, path, path)
      check.checked = true
      feedback.textContent = (check.disabled ? '已排除：' : '已勾选：') + path
      update()
    } catch (error) {
      feedback.textContent = error.message
    }
  }
  apply.onclick = () => {
    dialog.close()
    addExcludedPaths(available().filter(item => item.check.checked).map(item => item.path))
  }
  update()
  dialog.showModal()
}
