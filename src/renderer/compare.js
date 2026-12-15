// FR-08：只按原目标分组，避免将不同目录的同名文件混在一起。
function compareConflict(row, rows) {
  const dialog = $('compare-dialog')
  const key = (path) => previewPathKey(path.replaceAll('\\', '/'))
  const original = row.originalTargetPath || (!row.resolved && row.targetPath)
  const peers = []
  const seen = new Set([key(row.fromPath)])
  const proposals = new Map(state.proposals.map(item => [item.id, item]))
  const add = (path, item, existing = false) => {
    if (seen.has(key(path))) return
    seen.add(key(path))
    peers.push({ path, item, existing })
  }
  if (original) {
    if (row.existing) {
      const scanned = state.proposals.find(item => key(item.fromPath) === key(original) &&
        item.size === row.existing.size && Date.parse(item.modifiedAt) === Date.parse(row.existing.modifiedAt))
      add(original, scanned, true)
    }
    for (const item of state.proposals) {
      if (!item.attempted && item.status !== 'excluded' && key(item.targetPath) === key(original)) add(item.fromPath, item)
    }
    for (const other of rows) {
      if (other.originalTargetPath && key(other.originalTargetPath) === key(original)) {
        add(other.fromPath, proposals.get(other.proposalId))
      }
    }
  }
  const taskId = state.taskId
  function panel(label, path, item, info, existing = false) {
    const box = el('article', 'compare-file')
    const open = el('button', 'btn btn-sm', '打开文件')
    const status = el('div', 'hint')
    status.setAttribute('role', 'status')
    const id = existing ? row.proposalId : item?.id
    open.disabled = !id
    open.onclick = async () => {
      open.disabled = true
      status.textContent = ''
      try {
        await invoke('POST /v1/tasks/' + taskId + '/proposals/' + id + '/open',
          existing ? { existingConflictId: row.id } : undefined)
      } catch (error) {
        status.textContent = error.message
      } finally {
        open.disabled = false
      }
    }
    box.append(el('span', 'hint', label), el('strong', '', path.split(/[\\/]/).pop()),
      el('div', 'path-line', path))
    if (info) box.append(el('div', 'hint', formatBytes(info.size) + ' · ' + new Date(info.modifiedAt).toLocaleString()))
    box.append(el('div', 'compare-text', item?.snippet || '没有可用的正文片段，请打开文件查看。'), open, status)
    return box
  }
  let index = 0
  const left = panel('当前文件', row.fromPath, proposals.get(row.proposalId), row.incoming)
  function render() {
    const peer = peers[index]
    const right = peer ? panel(peer.existing ? '目标位置已有文件' : '同批待整理文件',
      peer.path, peer.item, peer.existing ? row.existing : peer.item, peer.existing)
      : el('article', 'compare-file', '无法确认另一份文件的位置，请重新扫描后核对。')
    $('compare-files').replaceChildren(left, right)
    $('compare-switch').hidden = peers.length < 2
    $('compare-count').textContent = '对比文件 ' + (index + 1) + ' / ' + peers.length
    $('compare-prev').disabled = index === 0
    $('compare-next').disabled = index + 1 >= peers.length
  }
  $('compare-prev').onclick = () => { index--; render() }
  $('compare-next').onclick = () => { index++; render() }
  dialog.onclose = () => {
    $('compare-files').replaceChildren()
    $('compare-prev').onclick = $('compare-next').onclick = dialog.onclose = null
  }
  render()
  dialog.showModal()
}
