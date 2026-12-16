// 仅记住是否看过引导，不记录目录、文件或配置内容。
function setupGuide() {
  const key = 'folio.guide.seen'
  const dialog = $('guide')
  const steps = [
    ['rules', 'set-conflictPolicy', '目标重名时的默认选择', '遇到同名文件怎么办？',
      '默认跳过并保留原文件。也可以选择改名保留两份，或每次询问。分析后有同名文件时，会先进入处理页。可以并排对比、批量选择策略，也可以单独修改名称。'],
    ['rules', 'set-suggestNamesFromContent', '根据正文关键词自动生成文件名', '给含糊的文件名生成建议',
      '需要时开启正文关键词改名，点击「保存规则」。预览时可以批量采纳，也可以单独改名。建议不会立即改变文件。'],
    ['settings', 'set-modelProvider', '模型来源', '选择分析方式',
      '第一次使用可以直接保留默认的本地规则，无需配置模型。已有本机模型时，可检测并选择模型，再保存模型配置。这里也能重新查看引导。'],
    ['organize', 'pick-dir', '选择目录', '先选一个小目录试试',
      '选择一个或多个目录，勾选要处理的文件类型，排除不想扫描的内容，再开始扫描。扫描和分析期间文件保持原位。'],
    ['organize', 'stepbar', '整理步骤', '核对后再执行',
      '分析完成后，按目录和分类核对原名、新名与去向。确认要处理的文件，再点击执行。结果页可用正文关键词找回本次整理的文件。'],
    ['search', 'search-input', '搜索框', '忘了文件名也能搜',
      '选择范围后发送「帮我找差旅报销材料」，使用本机模型时可以继续追问「只要 PDF」。要搜索其他目录，先选择已授权索引目录，再为目录建立索引。'],
    ['records', 'record-tabs', '任务状态筛选', '回看整理和撤销',
      '按状态筛选历史任务，查看整理结果。需要撤销时，在规则设定的期限内操作，已被修改或占用的文件可能无法恢复。'],
  ]
  let index = 0
  let origin = 'organize'
  let target
  function point() {
    if (!dialog.open || !target) return
    const tab = document.querySelector('#nav .is-active').getBoundingClientRect()
    Object.assign($('guide-page').style, {
      left:tab.left + 'px', top:tab.top + 'px', width:tab.width + 'px', height:tab.height + 'px',
    })
    const rect = target.getBoundingClientRect()
    const arrow = $('guide-arrow')
    const right = rect.right + 74 < innerWidth
    arrow.style.left = Math.max(0, right ? rect.right + 10 : rect.left - 70) + 'px'
    arrow.style.top = Math.max(0, rect.top + rect.height / 2 - 24) + 'px'
    arrow.style.transform = right ? 'none' : 'rotate(180deg)'
    const bounds = arrow.getBoundingClientRect()
    $('guide-action').style.left = (right ? bounds.right - 24 : bounds.left + 2) + 'px'
    $('guide-action').style.top = bounds.top + 13 + 'px'
  }
  window.addEventListener('resize', point)
  window.addEventListener('scroll', point, true)
  function render() {
    target?.classList.remove('guide-target')
    const [page, id, control, title, text] = steps[index]
    showPage(page)
    target = $(id)
    if (!target.getClientRects().length) target = $('stepbar')
    if (target.type === 'checkbox') target = target.closest('label')
    target.classList.add('guide-target')
    $('guide-progress').textContent = '新手引导  ' + (index + 1) + ' / ' + steps.length
    $('guide-page-name').textContent = PAGE_META[page].title + '页'
    $('guide-control-name').textContent = target.id === 'stepbar' ? '整理步骤' : control
    $('guide-title').textContent = title
    $('guide-text').textContent = text
    $('guide-back').disabled = index === 0
    $('guide-next').textContent = index === steps.length - 1 ? '完成引导' : '下一步'
    if (target.getBoundingClientRect().bottom > dialog.getBoundingClientRect().top - 16) {
      target.scrollIntoView({ block: 'center' })
    }
    point()
  }
  function start() {
    origin = document.querySelector('.page:not([hidden])').dataset.page
    index = 0
    dialog.showModal()
    render()
  }
  $('guide-next').onclick = () => {
    if (++index === steps.length) finish()
    else render()
  }
  $('guide-back').onclick = () => { index--; render() }
  $('guide-skip').onclick = finish
  dialog.oncancel = event => {
    event.preventDefault()
    finish()
  }
  function finish() {
    dialog.close()
    target.classList.remove('guide-target')
    try { localStorage.setItem(key, '1') } catch { /* 存储不可用时仍可完成引导 */ }
    showPage(origin)
    promptConflicts()
  }
  $('guide-replay').onclick = start
  let seen = false
  try { seen = localStorage.getItem(key) === '1' } catch { /* 使用首次启动流程 */ }
  if (!seen) start()
}
setupGuide()
