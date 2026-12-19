async function previewPdf(content, view, tools, register) {
  const pdf = await import('../shared/pdfjs/legacy/build/pdf.mjs')
  if (!view.isConnected) return
  pdf.GlobalWorkerOptions.workerSrc = new URL('../shared/pdfjs/legacy/build/pdf.worker.mjs', location.href).href
  const task = pdf.getDocument({ data: Uint8Array.from(atob(content), c => c.charCodeAt(0)), isEvalSupported:false,
    useSystemFonts:true, maxImageSize:16000000 })
  register(() => void task.destroy())
  task.onPassword = () => { view.textContent = '加密文件请打开原件查看'; void task.destroy() }
  const doc = await task.promise
  const prev = el('button','btn btn-sm','上一页')
  const next = el('button','btn btn-sm','下一页')
  const count = el('span','hint')
  tools.append(prev,count,next)
  let index = 1
  async function draw() {
    prev.disabled = next.disabled = true
    try {
      const page = await doc.getPage(index)
      const base = page.getViewport({ scale:1 })
      const viewport = page.getViewport({ scale:Math.min(1300/base.width,2400/base.height) })
      const canvas = el('canvas')
      canvas.width = viewport.width
      canvas.height = viewport.height
      await page.render({ canvasContext:canvas.getContext('2d'), viewport }).promise
      view.replaceChildren(canvas)
      view.scrollTop = 0
      count.textContent = index + ' / ' + doc.numPages
      page.cleanup()
    } catch { view.textContent = '此页无法显示，请打开文件核对。' }
    prev.disabled = index === 1
    next.disabled = index === doc.numPages
  }
  prev.onclick = () => { index--; void draw() }
  next.onclick = () => { index++; void draw() }
  await draw()
}

// FR-08：只按原目标分组，避免将不同目录的同名文件混在一起。
function conflictPeers(row, rows, related = []) {
  const key = (path) => previewPathKey(path.replaceAll('\\', '/'))
  const original = row.originalTargetPath || (!row.resolved && row.targetPath)
  const peers = []
  const seen = new Set([key(row.fromPath)])
  const items = reviewItems()
  const proposals = new Map(items.map(item => [item.id, item]))
  peers.push({ path: row.fromPath, item: proposals.get(row.proposalId), info: row.incoming })
  const add = (path, item, existing = false) => {
    if (seen.has(key(path))) return
    seen.add(key(path))
    peers.push({ path, item, existing })
  }
  for (const item of related) add(item.fromPath, item)
  if (original) {
    if (row.existing) {
      const scanned = items.find(item => key(item.fromPath) === key(original) &&
        item.size === row.existing.size && Date.parse(item.modifiedAt) === Date.parse(row.existing.modifiedAt))
      add(original, scanned, true)
    }
    for (const item of items) {
      if (!item.attempted && item.status !== 'excluded' && key(item.targetPath) === key(original)) add(item.fromPath, item)
    }
    for (const other of rows) {
      if (other.originalTargetPath && key(other.originalTargetPath) === key(original)) {
        add(other.fromPath, proposals.get(other.proposalId))
      }
    }
  }
  return peers
}

// 三份及以上同名文件共用一个对比清单：A / B / C 按处理清单顺序排列，目标已有文件列在最后。
function conflictGroupPeers(group) {
  const peers = group.members.map((item, index) => ({
    path: item.fromPath, item, info: item, existing: false, label: conflictGroupLabel(index),
  }))
  if (group.existing) {
    const existingRow = group.rows.find((row) => row.existing) || group.rows[0]
    const target = group.targetPath
    const key = (path) => previewPathKey(path.replaceAll('\\', '/'))
    const scanned = reviewItems().find((item) => key(item.fromPath) === key(target) &&
      item.size === existingRow.existing.size &&
      Date.parse(item.modifiedAt) === Date.parse(existingRow.existing.modifiedAt))
    peers.push({
      path: target, item: scanned, info: existingRow.existing, existing: true, label: '目标已有文件',
    })
  }
  return peers
}

function compareConflict(row, rows, related = [], indices = [0, 1], group = null) {
  const dialog = $('compare-dialog')
  const peers = group ? conflictGroupPeers(group) : conflictPeers(row, rows, related)
  const taskId = state.taskId
  dialog.onclose?.()
  const stay = $('compare-stay')
  stay.replaceChildren()
  const draft = group ? ensureConflictGroupDraft(group) : collisionDrafts.get(row.id)
  if (group) {
    const control = renderConflictGroupControl(group, draft, () => {
      control.sync()
      draft.sync?.()
    }, { scope: 'compare' })
    stay.append(control.node,
      el('div','hint','选择会同步到处理清单，返回后点击「应用勾选项」。移动前仍需确认。'))
  } else if (draft?.strategy === 'skipFile') {
    stay.append(stayChoice(row, draft, draft.peer, draft.syncStay),
      el('div','hint','选择会同步到处理列表，返回后点击「应用勾选项」。移动前仍需确认。'))
  }
  const cleanups = new Map()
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
    const target = item?.targetPath || (existing ? path : row.targetPath)
    if (target) {
      const directory = el('div', 'compare-target', (existing && !item ? '所在目录　' : '目标目录　') +
        movementDirectories(path, target, state.previewScopeRoots)[1])
      directory.title = targetDirectory(target)
      box.append(directory)
    }
    if (info) box.append(el('div', 'hint', formatBytes(info.size) + ' · ' + new Date(info.modifiedAt).toLocaleString()))
    const view = el('div', 'compare-text', '正在读取文件…')
    const tools = el('div', 'row')
    const rename = el('button', 'btn btn-sm', '重命名')
    const move = el('button', 'btn btn-sm btn-primary', '改目录')
    const editable = item && !item.attempted && item.status !== 'excluded' && state.taskStatus === 'ready'
    rename.disabled = move.disabled = !editable
    rename.onclick = () => {
      if (group) {
        dialog.close()
        renameConflictMember(item)
        return
      }
      reviewNames([item], true)
    }
    move.onclick = async () => {
      dialog.close()
      const submitted = await moveReviewedItems([item])
      if (group && submitted) return
      if (!submitted && state.taskId === taskId && !state.busy) compareConflict(row, rows, related, indices, group)
    }
    tools.append(open, rename, move)
    if (!editable) tools.append(el('span', 'hint', '不在当前可编辑范围，仅可查看'))
    box.append(tools, view, status)
    if (id) {
      const url = 'POST /v1/tasks/' + taskId + '/proposals/' + id + '/preview'
      invoke(url, existing ? { existingConflictId: row.id } : undefined).then(async result => {
        if (!box.isConnected) return
        status.textContent = result.note || ''
        if (!result.content) {
          view.textContent = item?.snippet ? '扫描片段\n' + item.snippet : '无法直接预览，请打开文件查看。'
        } else if (result.format === 'pdf') {
          await previewPdf(result.content, view, tools, cleanup => cleanups.set(box, cleanup))
        } else if (result.format === 'sheet') {
          const table = el('table')
          for (const line of result.content.split(/\r?\n/).slice(0, 1000)) {
            const tr = table.insertRow()
            for (const value of line.split(path.toLowerCase().endsWith('.csv') ? ',' : '\t').slice(0, 100)) {
              tr.insertCell().textContent = value
            }
          }
          view.replaceChildren(table)
          status.textContent = '表格预览最多显示 1,000 行、100 列'
        } else if (result.format === 'text') {
          view.textContent = result.content
        } else {
          const img = el('img')
          img.onerror = () => { view.textContent = '图片无法显示' }
          img.src = 'data:image/' + result.format + ';base64,' + result.content
          view.replaceChildren(img)
        }
      }).catch(error => { view.textContent = '预览失败，请打开文件核对。'; status.textContent = error.message })
    }
    return box
  }
  const host = $('compare-files')
  function render(side) {
    const old = host.children[side]
    cleanups.get(old)?.()
    cleanups.delete(old)
    const peer = peers[indices[side]]
    const box = peer ? panel(peer.existing ? (peer.label ? peer.label + ' · 目标位置已有文件' : '目标位置已有文件')
      : (peer.label ? peer.label + ' · 本次整理文件' : '本次整理文件'),
      peer.path, peer.item, peer.existing ? row.existing : peer.info ?? peer.item, peer.existing)
      : el('article', 'compare-file', '无法确认另一份文件的位置，请重新扫描后核对。')
    if (peers.length > 2) {
      const bar = el('div', 'compare-picker')
      const picker = el('select')
      const label = side === 0 ? '左侧文件' : '右侧文件'
      picker.setAttribute('aria-label', label)
      picker.title = peer.path
      peers.forEach(({ path, label }, index) => {
        const option = new Option((label || String(index + 1)) + ' · ' + path, String(index))
        option.disabled = index === indices[1 - side]
        picker.add(option)
      })
      picker.selectedIndex = indices[side]
      picker.onchange = () => {
        const next = picker.selectedIndex
        if (next < 0 || next === indices[1 - side]) return
        indices[side] = next
        const opposite = host.children[1 - side].querySelector('select')
        for (const option of opposite.options) option.disabled = option.index === next
        render(side)
        host.children[side].querySelector('select').focus()
      }
      bar.append(el('span', 'hint', label), picker)
      box.prepend(bar)
    }
    if (old) old.replaceWith(box)
    else host.append(box)
  }
  dialog.onclose = () => {
    if (dialog.open) return
    for (const cleanup of cleanups.values()) cleanup()
    cleanups.clear()
    host.replaceChildren()
    dialog.onclose = null
  }
  render(0)
  render(1)
  dialog.showModal()
}
