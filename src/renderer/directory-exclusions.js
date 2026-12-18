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

// 仅缓存系统选择器返回的目录，以及展开目录树时按需读取的子目录；不接受手输路径。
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
  const feedback = $('batch-feedback')
  const existing = new Set(state.exclusions.dirs.map(exclusionKey))
  const choices = new Map()
  const multiple = state.dirs.length > 1
  $('batch-parent').textContent = multiple ? '点击箭头逐层展开目录，勾选后可一起添加。' : state.dirs[0]
  list.replaceChildren()
  feedback.textContent = ''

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

  function renderTree(container, parentPath, depth) {
    const children = exclusionChildren.get(exclusionKey(parentPath)) ?? []
    for (const childPath of children) {
      const wrap = el('div', 'exclude-node')
      const row = el('div', 'exclude-row')
      row.style.setProperty('--depth', String(depth))
      const toggle = el('button', 'exclude-toggle', '▸')
      toggle.type = 'button'
      toggle.setAttribute('aria-label', '展开或收起 ' + childPath)
      toggle.setAttribute('aria-expanded', 'false')
      const childrenHost = el('div', 'exclude-children')
      childrenHost.hidden = true
      let rendered = false
      toggle.onclick = async () => {
        if (!rendered) {
          if (!exclusionChildren.has(exclusionKey(childPath))) {
            toggle.disabled = true
            try {
              const result = await invoke('POST /v1/system/list-directories', { path: childPath })
              exclusionChildren.set(exclusionKey(childPath), Array.isArray(result?.children) ? result.children : [])
            } catch (error) {
              feedback.textContent = error.message
              toggle.disabled = false
              return
            }
            toggle.disabled = false
          }
          renderTree(childrenHost, childPath, depth + 1)
          rendered = true
          if (!childrenHost.childElementCount) {
            childrenHost.append(el('p', 'hint', '没有子目录。'))
            toggle.textContent = ''
            toggle.disabled = true
          }
        }
        if (!toggle.disabled) {
          childrenHost.hidden = !childrenHost.hidden
          toggle.textContent = childrenHost.hidden ? '▸' : '▾'
          toggle.setAttribute('aria-expanded', String(!childrenHost.hidden))
        }
        update()
      }
      row.append(toggle)
      addChoice(row, childPath, childPath.split(/[\\/]/).pop())
      wrap.append(row, childrenHost)
      container.append(wrap)
    }
  }

  function update() {
    const items = [...choices.values()].filter(item => !item.check.disabled)
    const count = items.filter(item => item.check.checked).length
    all.disabled = items.length === 0
    all.checked = count > 0 && count === items.length
    all.indeterminate = count > 0 && !all.checked
    apply.disabled = count === 0
    apply.textContent = '添加所选（' + count + '）'
  }

  for (const root of state.dirs) {
    const rootKey = exclusionKey(root)
    const group = el('div')
    if (multiple) {
      const head = el('div', 'exclude-root')
      const arrow = el('button', 'btn btn-sm', '▸')
      const name = el('span', '', root)
      arrow.setAttribute('aria-label', '展开或收起 ' + root)
      arrow.setAttribute('aria-expanded', 'false')
      group.hidden = true
      let rendered = false
      const renderRoot = () => {
        if (rendered) return
        renderTree(group, root, 0)
        rendered = true
        if (!group.childElementCount) group.append(el('p', 'hint', '没有可选的子目录。'))
      }
      const setOpen = (open) => {
        group.hidden = !open
        arrow.textContent = open ? '▾' : '▸'
        arrow.setAttribute('aria-expanded', String(open))
      }
      const toggle = async () => {
        if (!group.hidden) {
          setOpen(false)
          return
        }
        if (!exclusionChildren.has(rootKey)) {
          arrow.disabled = true
          try {
            const result = await invoke('POST /v1/system/list-directories', { path: root })
            exclusionChildren.set(rootKey, Array.isArray(result?.children) ? result.children : [])
          } catch (error) {
            feedback.textContent = error.message
            arrow.disabled = false
            return
          }
          arrow.disabled = false
        }
        renderRoot()
        setOpen(true)
        update()
      }
      arrow.onclick = toggle
      name.ondblclick = toggle
      head.append(arrow, name)
      list.append(head)
      list.append(group)
      if (exclusionChildren.has(rootKey)) renderRoot()
      continue
    }
    if (exclusionChildren.has(rootKey)) {
      renderTree(group, root, 0)
      if (!group.childElementCount) group.append(el('p', 'hint', '没有可选的子目录。'))
    } else {
      group.append(el('p', 'hint', '正在读取子目录…'))
      void invoke('POST /v1/system/list-directories', { path: root }).then((result) => {
        exclusionChildren.set(rootKey, Array.isArray(result?.children) ? result.children : [])
        group.replaceChildren()
        renderTree(group, root, 0)
        if (!group.childElementCount) group.append(el('p', 'hint', '没有可选的子目录。'))
        update()
      }).catch((error) => {
        group.replaceChildren(el('p', 'hint', error.message))
      })
    }
    list.append(group)
  }
  if (!state.dirs.length) list.append(el('p', 'hint', '没有可选的子目录。'))
  list.onchange = update
  all.onchange = () => {
    for (const item of [...choices.values()].filter(entry => !entry.check.disabled)) item.check.checked = all.checked
    update()
  }
  $('batch-deeper').onclick = async () => {
    try {
      const path = await pickDirectory('选择整理目录下的子目录')
      if (!path || !dialog.open) return
      const key = exclusionKey(path)
      if (!state.dirs.some(root => key === exclusionKey(root) || key.startsWith(exclusionKey(root) + '\\'))) {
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
    addExcludedPaths([...choices.values()].filter(item => !item.check.disabled && item.check.checked).map(item => item.path))
  }
  update()
  dialog.showModal()
}
