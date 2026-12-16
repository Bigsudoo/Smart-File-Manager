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
  state.resultGroup = null
  state.resultReturn = null
  resetResultView()
  window.scrollTo(0, 0)
}

function openResultGroup(key, folder) {
  state.resultReturn = { folder: state.resultFolder, page: state.resultPage, y: window.scrollY, key }
  state.resultFolder = folder
  state.resultGroup = key
  renderResultList()
  window.scrollTo(0, 0)
  $('result-back').focus({ preventScroll: true })
}

function returnToResultSummary() {
  const saved = state.resultReturn
  if (!saved) return
  state.resultFolder = saved.folder
  state.resultReturn = state.resultGroup = null
  $('result-query').value = $('result-filter').value = ''
  renderResultList(saved.page)
  const button = [...$('result-items').querySelectorAll('button')].find(node => node.dataset.group === saved.key)
  button?.focus({ preventScroll: true })
  window.scrollTo(0, saved.y)
}

function renderResultNavigation() {
  const root = state.resultTree
  const folder = state.resultFolder
  const trail = []
  for (let node = folder; node; node = node.parent) trail.unshift(node)
  const list = $('result-category-list')
  const scroll = list.parentElement.scrollTop
  list.replaceChildren()
  const labels = new Set()
  const duplicates = new Set()
  for (const node of root.children) {
    if (labels.has(node.label)) duplicates.add(node.label)
    labels.add(node.label)
  }
  for (const node of [root, ...root.children]) {
    const button = el('button', 'category')
    button.setAttribute('aria-pressed', String(node === (trail[1] || root)))
    button.title = node.path || node.label
    const name = el('span', '', node.label)
    if (duplicates.has(node.label) && node !== root) name.append(el('small', '', targetDirectory(node.path)))
    button.append(name, el('b', '', String(node.files.length)))
    button.onclick = () => selectResultFolder(node)
    list.append(button)
  }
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
  if (state.resultGroup) {
    const status = el('button', '', state.resultGroup.split(' · ')[0] + '明细')
    status.disabled = true
    crumbs.append(el('span', '', '›'), status)
  }
  crumbs.lastElementChild.setAttribute('aria-current', 'page')
  crumbs.scrollLeft = crumbs.scrollWidth
  $('result-back').hidden = !state.resultReturn
  const scope = state.resultGroup ? '当前分组' : folder === root ? '本次整理' : folder.label
  $('result-query').placeholder = '在「' + scope + '」中搜索'
  $('result-query').setAttribute('aria-label', $('result-query').placeholder)
}
