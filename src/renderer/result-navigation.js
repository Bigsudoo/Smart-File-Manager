function resultPath(item) {
  return item.result === 'success' ? item.toPath : item.fromPath
}

// FR-10：用执行后的实际位置建树，保留不同来源下同名目录的独立范围。
function buildResultTree(items, roots) {
  const root = { label: '全部结果', path: '', files: items, parent: null }
  const groups = collectPreviewGroups(items.map(item => ({ item, targetPath: resultPath(item) })), roots)
  root.children = [...groups.values()]
  root.locations = new Map()
  function index(folder, parent) {
    folder.parent = parent
    folder.label = folder.path.split(/[\\/]/).filter(Boolean).pop() || folder.path
    folder.files = folder.items.map(entry => entry.item)
    for (const file of folder.files) root.locations.set(file, folder)
    for (const child of folder.children.values()) {
      index(child, folder)
      for (const file of child.files) folder.files.push(file)
    }
  }
  for (const folder of root.children) index(folder, root)
  return root
}

function selectResultFolder(folder) {
  state.resultFolder = folder
  resetResultView()
  window.scrollTo(0, 0)
}

function resultEntries(folder) {
  const directories = [...folder.children.values()].map(directory => ({ directory }))
  return directories.concat((folder.items ?? []).map(entry => entry.item))
}

function resultFolderButton(directory) {
  const button = el('button', 'result-row result-directory')
  button.type = 'button'
  button.title = directory.path
  button.append(el('span', '', '📁  ' + directory.label), el('span', 'hint', '文件夹'),
    el('span', '', directory.files.length + ' 个文件'))
  function enter() {
    selectResultFolder(directory)
    $('result-back').focus({ preventScroll: true })
  }
  button.onclick = event => {
    if (!event.detail) return enter()
    button.focus()
  }
  button.ondblclick = enter
  return button
}

function renderResultNavigation() {
  const root = state.resultTree
  const folder = state.resultFolder
  const trail = []
  for (let node = folder; node; node = node.parent) trail.unshift(node)
  const list = $('result-category-list')
  const scroll = list.parentElement.scrollTop
  list.replaceChildren()
  const all = el('button', 'category')
  all.type = 'button'
  all.setAttribute('aria-pressed', String(folder === root))
  all.append(el('span', '', root.label), el('small', '', String(root.files.length)))
  all.onclick = () => selectResultFolder(root)
  list.append(all)
  renderFolderTree(list, root.children, trail.map(node => node.key), node => node.files.length, selectResultFolder)
  list.parentElement.scrollTop = scroll
  const crumbs = $('result-crumbs')
  crumbs.replaceChildren()
  for (const node of trail) {
    if (node !== root) crumbs.append(el('span', '', '›'))
    const button = el('button', '', node.label)
    button.title = node.path || node.label
    button.onclick = () => selectResultFolder(node)
    crumbs.append(button)
  }
  crumbs.lastElementChild.setAttribute('aria-current', 'page')
  crumbs.scrollLeft = crumbs.scrollWidth
  $('result-back').hidden = !folder.parent
  const scope = folder === root ? '本次整理' : folder.label
  $('result-query').placeholder = '在「' + scope + '」中搜索'
  $('result-query').setAttribute('aria-label', $('result-query').placeholder)
}
