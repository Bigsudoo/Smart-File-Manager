// 仅记住是否看过引导，不记录目录、文件或配置内容。
function setupGuide() {
  const key = 'folio.guide.seen'
  const dialog = $('guide')
  const steps = [
    {
      page: 'settings', id: 'discover-model', control: '检测本机模型',
      title: '🧠 第 1 站 · 先设置分析方式',
      text: '第一次使用一般没有本地模型：\n• 不装模型也能用，默认「本地规则」就可以开始整理。\n• 电脑装有 Ollama / LM Studio 时，点「检测本机模型」，发现后会自动保存并切换为本地模型。\n• 也可以手动填写本机服务地址和模型名，再点「保存模型配置」。',
    },
    {
      page: 'rules', id: 'pick-rule-dir', control: '长期排除名单',
      title: '📝 第 2 站 · 规则与长期排除',
      text: '把不想整理的内容先排除掉：\n• 点「选择目录…」选中的目录会立刻加入长期排除名单并自动保存，不需要再点保存。\n• 关键词或后缀输入后按回车即可加入；启用开关和删除也会自动保存。\n• 这里还能设置单批上限、重命名模板，以及是否根据正文自动生成文件名。',
    },
    {
      page: 'organize', id: 'pick-dir', control: '选择目录',
      title: '📁 第 3 站 · 整理第 1 步：选择目录',
      text: '🧭 整理全流程：📁 选择目录 → 🔍 扫描分析 → 👀 核对预览 → ✅ 确认并执行 → 📋 记录与撤销\n点「选择目录…」授权要整理的文件夹。扫描和预览阶段不会改动原文件，只有你确认执行后才会移动。',
    },
    {
      page: 'organize', id: 'pick-exclude-dir', control: '添加排除目录',
      title: '🚫 可选：排除不想整理的内容',
      text: '点「添加排除目录…」可以逐层展开目录树，勾选任意层级的子目录；也可以用关键词或后缀快速排除。\n不在这次整理范围内的文件可以不用管，扫描时不会动它们。',
    },
    {
      page: 'organize', id: 'scan', control: '开始扫描',
      title: '🔍 第 2 步：开始扫描',
      text: '确认「文件类型」（📄 文档 / 🗜 压缩包 / 🖼 图片 / 🎬 视频）后点「开始扫描」。\n系统会读取文件名和可解析的正文，生成「分类建议」；此阶段只读，不会移动文件。',
    },
    {
      page: 'organize', id: 'preview-card', control: '虚拟整理示例',
      title: '👀 第 3–5 步：虚拟整理全流程',
      text: '扫描完成后，原来的授权卡片会变成「整理预览」。下面是虚拟示例，帮你先看懂每一步要怎么做：',
      sample: '📄 虚拟示例：财务报表.md　原目录「根目录」→ 目标目录「财务与税务 / 财务报表」',
      flow: [
        ['📁', '选择目录', '「选择目录…」授权文件夹；可添加排除项'],
        ['🔍', '扫描分析', '「开始扫描」识别文件类型与用途'],
        ['👀', '核对预览', '看「原目录 → 目标目录」，逐条确认、改目标或排除；同名冲突会单独提示'],
        ['✅', '确认执行', '先「确认所选」，再「执行已确认文件」；执行前会列出全部目标目录'],
        ['📋', '记录与撤销', '「记录」页查看变更清单；符合条件的批次可撤销，空分类目录会一起清理'],
      ],
    },
    {
      page: 'records', id: 'record-tabs', control: '任务状态筛选',
      title: '📋 最后一步：记录与撤销',
      text: '整理完成后，在「记录」里按状态筛选任务：\n• 点「查看变更清单」核对每个文件的原路径 → 目标路径和结果。\n• 需要还原时点击「撤销这批」；被修改或被占用的文件会标为不可恢复，绝不覆盖。',
    },
    {
      page: 'search', id: 'search-input', control: '搜索框',
      title: '🔍 顺手找文件：支持继续追问',
      text: '选择范围后输入描述，例如「帮我找一份和演出安排有关的文件」，还可以继续追问「只看 PDF」「只看今年的」。\n要搜索其他目录，先选择「已授权索引目录」，再为目录建立索引。',
    },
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
  function renderDemo(step) {
    const host = $('guide-demo')
    host.replaceChildren()
    host.hidden = !step.flow && !step.sample
    if (step.sample) host.append(el('div', 'guide-sample', step.sample))
    if (step.flow) {
      const flow = el('div', 'guide-flow')
      for (const [icon, title, detail] of step.flow) {
        const row = el('div', 'guide-flow-step')
        row.append(el('span', 'guide-flow-icon', icon), el('strong', undefined, title), el('span', undefined, detail))
        flow.append(row)
      }
      host.append(flow)
    }
  }
  function render() {
    target?.classList.remove('guide-target')
    const step = steps[index]
    const { page, id, control, title, text } = step
    showPage(page)
    target = $(id)
    if (!target || !target.getClientRects().length) {
      target = document.querySelector('.page:not([hidden]) .card:not([hidden])') || $('nav')
    }
    if (target.type === 'checkbox') target = target.closest('label')
    target.classList.add('guide-target')
    $('guide-progress').textContent = '新手引导  ' + (index + 1) + ' / ' + steps.length
    $('guide-page-name').textContent = PAGE_META[page].title + '页'
    $('guide-control-name').textContent = control
    $('guide-title').textContent = title
    $('guide-text').textContent = text
    renderDemo(step)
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
    target?.classList.remove('guide-target')
    try { localStorage.setItem(key, '1') } catch { /* 存储不可用时仍可完成引导 */ }
    showPage(origin)
  }
  $('guide-replay').onclick = start
  let seen = false
  try { seen = localStorage.getItem(key) === '1' } catch { /* 使用首次启动流程 */ }
  if (!seen) start()
}
setupGuide()
