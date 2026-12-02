/** 将系统选择结果按 Windows 路径比较去重，保留第一次添加的顺序和拼写。 */
function appendExcludedDirectories(existing, selected) {
  const key = (path) => path.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
  const seen = new Set(existing.map(key))
  const before = existing.length
  for (const path of selected) {
    const normalized = key(path)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    existing.push(path)
  }
  return existing.length - before
}
