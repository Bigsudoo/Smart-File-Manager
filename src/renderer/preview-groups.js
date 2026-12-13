function targetDirectory(path) {
  const directory = path.replace(/[\\/][^\\/]*$/, '')
  return /^(?:[a-z]:)?$/i.test(directory) && /^[\\/]/.test(path.slice(directory.length))
    ? path.slice(0, directory.length + 1) : directory
}

function previewPathKey(path) {
  return /^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path
}

function collectPreviewGroups(proposals, scopeRoots, combineCategories = false) {
  const groups = new Map()
  const roots = scopeRoots.map((root) => {
    const path = root.replaceAll('\\', '/').replace(/\/+$/, '')
    return { path, key: previewPathKey(path) }
  }).sort((a, b) => b.path.length - a.path.length)

  for (const proposal of proposals) {
    const unclassified = proposal.topic === null || proposal.topic === '未归类'
    const directory = targetDirectory(proposal.targetPath)
    const path = directory.replaceAll('\\', '/').replace(/\/+$/, '')
    const key = previewPathKey(path)
    const scope = unclassified ? null : roots.find((root) => key === root.key || key.startsWith(`${root.key}/`))
    const root = scope && key !== scope.key ? scope : null
    const names = root ? path.slice(root.path.length + 1).split('/') : [unclassified ? '未归类（需复核）' : directory]
    let children = groups
    let currentPath = root?.path ?? ''
    let group
    for (const [depth, name] of names.entries()) {
      const absolute = root ? (currentPath += `/${name}`) : path
      const groupPath = unclassified ? name : (directory.includes('\\') ? absolute.replaceAll('/', '\\') : absolute)
      // 跨来源视图只合并分类展示，建议仍各自保留完整的目标路径。
      const combined = combineCategories && root && depth === 0
      const groupKey = combined ? 'category:' + name.toLowerCase() : unclassified ? 'unclassified' : `directory:${previewPathKey(absolute)}`
      group = children.get(groupKey)
      if (!group) {
        group = {
          key: groupKey,
          path: combined ? name : groupPath || directory,
          label: !combined && depth === 0 ? groupPath || directory : name,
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
