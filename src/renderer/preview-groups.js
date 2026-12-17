function targetDirectory(path) {
  const directory = path.replace(/[\\/][^\\/]*$/, '')
  return /^(?:[a-z]:)?$/i.test(directory) && /^[\\/]/.test(path.slice(directory.length))
    ? path.slice(0, directory.length + 1) : directory
}

function previewPathKey(path) {
  return /^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path
}

function collectPreviewGroups(proposals, scopeRoots) {
  const groups = new Map()
  const roots = scopeRoots.map((root) => {
    const path = root.replaceAll('\\', '/').replace(/\/+$/, '')
    return { path, key: previewPathKey(path) }
  }).sort((a, b) => b.path.length - a.path.length)

  for (const proposal of proposals) {
    const excluded = proposal.status === 'excluded'
    const unclassified = excluded || proposal.topic === null || proposal.topic === '未归类'
    const directory = targetDirectory(proposal.targetPath)
    const path = directory.replaceAll('\\', '/').replace(/\/+$/, '')
    const key = previewPathKey(path)
    const scope = unclassified ? null : roots.find((root) => key === root.key || key.startsWith(`${root.key}/`))
    const root = scope && key !== scope.key ? scope : null
    const names = excluded ? ['已排除文件'] : root ? path.slice(root.path.length + 1).split('/') : [unclassified ? '未归类（需复核）' : directory]
    let children = groups
    let currentPath = root?.path ?? ''
    let group
    for (const [depth, name] of names.entries()) {
      const absolute = root ? (currentPath += `/${name}`) : path
      const groupPath = unclassified ? name : (directory.includes('\\') ? absolute.replaceAll('/', '\\') : absolute)
      const groupKey = excluded ? 'excluded' : unclassified ? 'unclassified' : `directory:${previewPathKey(absolute)}`
      group = children.get(groupKey)
      if (!group) {
        group = {
          key: groupKey,
          path: groupPath || directory,
          label: depth === 0 ? groupPath || directory : name,
          items: [],
          pendingItems: [],
          children: new Map(),
          count: 0,
        }
        children.set(groupKey, group)
      }
      group.count += 1
      if (proposal.status === 'pending') group.pendingItems.push(proposal)
      children = group.children
    }
    group.items.push(proposal)
  }

  return groups
}

// 预览和结果共用目录树。展开状态按完整路径保存，筛选时沿用原树的范围。
const lastFolderClick = new WeakMap()
const collapsedFolders = new WeakMap()

function renderFolderTree(list, roots, active, count, select) {
  const collapsed = collapsedFolders.get(list) ?? new Set()
  collapsedFolders.set(list, collapsed)
  const names = new Set()
  const repeated = new Set()
  const label = node => node.label.split(/[\\/]/).pop() || node.label
  for (const node of roots) {
    if (names.has(label(node))) repeated.add(label(node))
    names.add(label(node))
  }
  function append(node, parent, trail) {
    const path = [...trail, node.key]
    const row = el('div', 'folder-row')
    const children = el('div', 'folder-children')
    const toggle = el('button', 'folder-toggle')
    toggle.type = 'button'
    toggle.setAttribute('aria-label', '展开或折叠 ' + node.path)
    toggle.style.visibility = node.children.size ? 'visible' : 'hidden'
    function refresh() {
      children.hidden = collapsed.has(node.key)
      toggle.setAttribute('aria-expanded', String(!children.hidden))
      toggle.textContent = children.hidden ? '▸' : '▾'
    }
    toggle.onclick = () => {
      if (children.hidden) collapsed.delete(node.key)
      else collapsed.add(node.key)
      refresh()
    }
    if (active.includes(node.key) && active.at(-1) !== node.key) collapsed.delete(node.key)
    refresh()
    const button = el('button', 'category')
    button.type = 'button'
    button.title = node.path
    button.setAttribute('aria-pressed', String(active.at(-1) === node.key))
    const name = !trail.length && repeated.has(label(node)) ? node.path : label(node)
    button.append(el('span', '', name), el('small', '', String(count(node, path))))
    // 单击选中后列表会重建，第二击可能落在新的按钮上。
    button.onclick = event => {
      const last = lastFolderClick.get(list)
      if (node.children.size && event.detail && last?.key === node.key &&
          (event.detail === 2 || event.timeStamp - last.time < 500)) {
        lastFolderClick.delete(list)
        toggle.click()
        return
      }
      lastFolderClick.set(list, event.detail ? { key: node.key, time: event.timeStamp } : null)
      select(node, path)
    }
    row.append(toggle, button)
    parent.append(row)
    if (node.children.size) {
      parent.append(children)
      for (const child of node.children.values()) append(child, children, path)
    }
  }
  for (const node of roots) append(node, list, [])
}

function previewFolderItems(folder, ranked, searching) {
  if (!folder) return ranked
  const items = []
  function collect(group) {
    items.push(...group.items)
    group.children.forEach(collect)
  }
  collect(folder)
  if (!searching) return items
  const included = new Set(items)
  return ranked.filter(item => included.has(item))
}

function isManuallyReviewed(item) {
  return item.confidenceTier === 'low' && item.status !== 'excluded' && item.topic &&
    item.topic !== '未归类' && item.reason?.startsWith('目标目录由用户指定')
}

function matchesPreviewFilter(item, filter) {
  if (filter === 'reviewed') return Boolean(isManuallyReviewed(item))
  if (filter === 'review') return item.status !== 'excluded' && item.confidenceTier === 'low' && !isManuallyReviewed(item)
  return filter === 'all' || item.status === filter
}

// FR-07、FR-10：只省略共同授权根。保留跨根路径，避免两个来源看起来相同。
function movementDirectories(from, to, roots) {
  const paths = [from, to].map(path => targetDirectory(path).replaceAll('\\', '/').replace(/\/+$/, ''))
  const keys = paths.map(previewPathKey)
  let base = ''
  for (const root of roots) {
    const path = root.replaceAll('\\', '/').replace(/\/+$/, '')
    const key = previewPathKey(path)
    if (path.length > base.length && keys.every(dir => dir === key || dir.startsWith(key + '/'))) base = path
  }
  return paths.map(path => {
    const relative = base ? path.slice(base.length + 1) : path
    return relative.replaceAll('/', ' › ') || (base ? '根目录' : '/')
  })
}

function movementLine(from, to, roots, result) {
  const line = el('div', 'movement')
  const oldName = from.split(/[\\/]/).pop()
  const newName = to.split(/[\\/]/).pop()
  const undone = result === 'reverted'
  const stayed = result === 'failed' || result === 'skipped'
  const name = stayed || undone ? oldName : newName
  const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toUpperCase() : ''
  const badge = el('span', 'file-kind', ext.slice(0, 4) || '文件')
  badge.dataset.kind = ext
  const file = el('div', 'movement-name')
  const text = el('div')
  const title = el('div', 'movement-title', name)
  title.title = name
  text.append(title)
  if (oldName !== newName) {
    const alternate = stayed || undone ? '原目标名：' + newName : '原名：' + oldName
    const previous = el('div', 'previous-name', alternate)
    previous.title = alternate
    text.append(previous)
  }
  file.append(badge, text)
  const [origin, destination] = movementDirectories(from, to, roots)
  const source = el('span', 'movement-source')
  source.append(el('bdi', '', origin))
  const target = el('span', 'movement-target')
  target.append(el('bdi', '', destination))
  source.title = '原路径：' + from
  target.title = (stayed || undone ? '原定目标：' : '目标路径：') + to
  const route = el('div', 'movement-route')
  route.append(source, el('span', 'direction', stayed ? '未移动' : undone ? '←' : '→'), target)
  route.classList.toggle('not-moved', stayed || undone)
  line.append(file, route)
  return line
}

function movementHeader(preview) {
  const header = el('div', 'movement-header ' + (preview ? 'preview-columns' : 'result-columns'))
  const columns = el('div', 'movement')
  const route = el('div', 'movement-route')
  route.append(el('span', '', '原目录'), el('span'), el('span', '', '目标目录'))
  columns.append(el('span', '', '文件名'), route)
  if (preview) header.append(el('span'), el('span', '', '置信度'))
  header.append(columns, el('span', '', '状态'), el('span', '', '操作'))
  return header
}
