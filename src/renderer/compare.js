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
function compareConflict(row, rows, related = []) {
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
  for (const item of related) add(item.fromPath, item)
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
  dialog.onclose?.()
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
    if (info) box.append(el('div', 'hint', formatBytes(info.size) + ' · ' + new Date(info.modifiedAt).toLocaleString()))
    const view = el('div', 'compare-text', '正在读取文件…')
    const tools = el('div', 'row')
    tools.append(open)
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
  let index = 0
  const left = panel('当前文件', row.fromPath, proposals.get(row.proposalId), row.incoming)
  function render() {
    const old = $('compare-files').lastElementChild
    cleanups.get(old)?.()
    cleanups.delete(old)
    const peer = peers[index]
    const right = peer ? panel(peer.existing ? '目标位置已有文件' : '同批待整理文件',
      peer.path, peer.item, peer.existing ? row.existing : peer.item, peer.existing)
      : el('article', 'compare-file', '无法确认另一份文件的位置，请重新扫描后核对。')
    if (!left.isConnected) $('compare-files').append(left, right)
    else old.replaceWith(right)
    $('compare-switch').hidden = peers.length < 2
    $('compare-count').textContent = '对比文件 ' + (index + 1) + ' / ' + peers.length
    $('compare-prev').disabled = index === 0
    $('compare-next').disabled = index + 1 >= peers.length
  }
  $('compare-prev').onclick = () => { index--; render() }
  $('compare-next').onclick = () => { index++; render() }
  dialog.onclose = () => {
    if (dialog.open) return
    for (const cleanup of cleanups.values()) cleanup()
    cleanups.clear()
    $('compare-files').replaceChildren()
    $('compare-prev').onclick = $('compare-next').onclick = dialog.onclose = null
  }
  render()
  dialog.showModal()
}
