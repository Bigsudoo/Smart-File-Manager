// 全屏虚拟整理引导：只演示界面与流程，不读取或改动任何真实文件。
function setupGuide() {
  const KEY = 'folio.guide.seen'
  const host = $('virtual-tour')
  let open = false
  let origin = 'organize'
  let page = 'organize'
  let visited = new Set()
  let timer = null
  let endTimer = null
  let v = null
  let lastRenderKey = ''

  const TARGETS = ['教学相关 › 实验报告', '财务与税务 › 财务报表', '规章制度 › 通知公告', '未归类']
  const STATUS = { pending: '待确认', confirmed: '已确认', conflict: '同名冲突', excluded: '已排除' }
  const PREVIEW_STEPS = [
    { target: '#vt-filter-row', icon: '🗂', title: '整理预览 · 缩小列表范围',
      text: '👈 左侧「文件分类」、顶部「筛选」和搜索框都能点：点分类只看某一类，点待确认/已确认/冲突/已复核只看对应状态；搜索框可以按文件名、路径或分类查找。' },
    { target: '#vt-confirm', icon: '☑', title: '整理预览 · 勾选并确认所选',
      text: '👈 先勾选要整理的文件（示例已勾选 2 份），再点「确认所选」。「☑ 全选」勾选当前列表，「☐ 取消勾选」清空选择。确认后文件才进入待执行。' },
    { target: '#vt-retarget-selected', icon: '✏️', title: '整理预览 · 调整或排除',
      text: '👈「取消确认」把已确认项撤回待确认；「排除所选」让文件留在原地不参与执行；「批量改目录…」给勾选文件统一更换目标目录。' },
    { target: '#vt-conflicts', icon: '🔎', title: '整理预览 · 同名检查与文件行',
      text: '👈 点「同名检查」处理重名冲突，可对比预览后选择保留两份并改名或留在原地。\n每行的「改目标…」改这一条的目标目录；「依据」打开右侧抽屉看分类理由，抽屉里还能重命名、排除或打开文件。' },
    { target: '#vt-execute', icon: '🚀', title: '整理预览 · 执行已确认文件',
      text: '👈 确认好文件后点「执行已确认文件（N 个文件）」：确认弹窗会列出全部目标目录，点「确认执行」才会真正移动文件。\n「删除本次整理」只删除记录，不会删除文件。', action: 'execute' },
  ]
  const SETTINGS_STEPS = [
    { target: '#vt-model-source', icon: '🧠', title: '设置 · 选择分析方式',
      text: '👈 第一次使用一般没有本地模型：不装模型也能用，默认「本地规则」就可以开始整理。\n电脑装有 Ollama / LM Studio 时，可以切换为本地模型。' },
    { target: '#vt-detect-model', icon: '🔍', title: '设置 · 检测本机模型',
      text: '👈 点「检测本机模型」，发现可用服务后会自动保存并切换为本地模型，不需要再点「保存模型配置」。' },
    { target: '#vt-model-actions', icon: '🧪', title: '设置 · 其他配置操作',
      text: '👈「保存模型配置」用于手动保存；「测试连接」检查服务是否可达；「查看发送预览」查看会发给模型的文件名、路径、类型和有限正文片段。', nextPage: 'rules' },
  ]
  const RULES_STEPS = [
    { target: '#vt-rule-batch', icon: '⚙️', title: '规则 · 单批上限',
      text: '👈 单批上限 = 每次点击「执行已确认文件」最多移动多少个文件（不是文件大小，范围 100–10000）。超过上限的文件会留在预览里，下一次继续整理。' },
    { target: '#vt-rule-template', icon: '🏷', title: '规则 · 重命名模板与正文改名',
      text: '👈 同名冲突自动改名会使用这里的模板（必须保留 {name}{n}{ext}）。\n下方开关可以按正文关键词自动生成文件名。' },
    { target: '#vt-rule-exclusions', icon: '🚫', title: '规则 · 长期排除名单',
      text: '👈 点「选择目录…」选中的目录会立即加入并自动保存，不需要再点保存；关键词或后缀输入后按回车也会自动保存。被排除的内容在扫描时会跳过。', nextPage: 'organize' },
  ]
  const COLLISION_STEPS = [
    { target: '#vt-collision-row', icon: '🔍', title: '同名处理 · 查看冲突与两种策略',
      text: '👈 目标目录已有同名文件时，冲突会列在这里。\n先点「对比预览」左右比较两份内容；「改目标目录」可以换个目标。处理方式可选「保留并留在原地」（当前文件不动）或「保留两份并改名」（自动编号）；需要自己起名就点「自定义重命名」。' },
    { target: '#vt-collision-apply', icon: '🛠', title: '同名处理 · 批量策略与应用',
      text: '👈 上方可以「全选」、用「批量选择策略」统一设置；确认后点「应用勾选项」。\n应用完成会回到整理预览，文件一份都不会丢；随时可点「返回整理预览」。', action: 'apply-collision' },
  ]

  function sampleRows() {
    return [
      { id: 'f1', name: '实验报告.pdf', fromDir: '课程资料', toDir: '教学相关 › 实验报告', tier: '依据充分', status: 'pending', category: '教学相关',
        reason: '正文包含实验目的、实验步骤和实验结论，用途明确。' },
      { id: 'f2', name: '财务报表.md', fromDir: '财务报表', toDir: '财务与税务 › 财务报表', tier: '依据一般', status: 'pending', category: '财务与税务',
        reason: '文件名指向财务报表，正文可读但缺少独立佐证。' },
      { id: 'f3', name: '通知公告.docx', fromDir: '通知公告', toDir: '规章制度 › 通知公告', tier: '依据充分', status: 'pending', category: '规章制度',
        reason: '正文包含发布部门、通知事项和生效日期。' },
      { id: 'f4', name: '通知公告.docx', fromDir: '旧资料', toDir: '规章制度 › 通知公告', tier: '需复核', status: 'conflict', category: '规章制度',
        reason: '与另一份同名文件指向同一目标目录，请先处理同名冲突。' },
      { id: 'f5', name: '扫描件.png', fromDir: '下载', toDir: '未归类', tier: '需复核', status: 'pending', category: '未归类',
        reason: '图片正文无法提取，暂时保留在「未归类」，可以改目标或打开核对。' },
    ]
  }

  function freshState() {
    return {
      picked: false,
      pickedPath: 'D:\\课程资料',
      advanced: false,
      exclusions: [],
      stage: 'auth',
      scanPercent: 0,
      scanPaused: false,
      filter: 'all',
      category: 'all',
      query: '',
      selected: new Set(['f1', 'f2']),
      rows: sampleRows(),
      modal: null,
      drawer: null,
      notice: '',
      settingsNotice: '',
      settingsDetected: false,
      rulesNotice: '',
      recordsNotice: '',
      result: { items: [], reverted: false },
      guideStep: { settings: 0, rules: 0, preview: 0, collisions: 0 },
      collisionStrategy: 'keepBoth',
    }
  }

  function stopTimers() {
    if (timer) clearInterval(timer)
    if (endTimer) clearTimeout(endTimer)
    timer = endTimer = null
  }

  function setNotice(text) {
    v.notice = text
    render()
  }

  function openTour() {
    stopTimers()
    origin = document.querySelector('.page:not([hidden])')?.dataset.page ?? 'organize'
    open = true
    page = 'organize'
    visited = new Set(['organize'])
    v = freshState()
    lastRenderKey = ''
    host.hidden = false
    host.setAttribute('aria-hidden', 'false')
    document.body.style.overflow = 'hidden'
    const app = document.querySelector('.app')
    if (app) app.inert = true
    render()
  }

  function finish() {
    stopTimers()
    open = false
    host.hidden = true
    host.setAttribute('aria-hidden', 'true')
    host.replaceChildren()
    document.body.style.overflow = ''
    const app = document.querySelector('.app')
    if (app) app.inert = false
    try { localStorage.setItem(KEY, '1') } catch { /* 存储不可用时仍可完成引导 */ }
    showPage(origin)
  }

  function progressLabel() {
    if (page === 'collisions') return '同名处理'
    if (page === 'organize') {
      if (v.stage === 'auth') return v.picked ? '第 1 步 · 已选目录' : '第 1 步 · 选择目录'
      if (v.stage === 'scanning') return '第 2 步 · 扫描分析'
      if (v.stage === 'preview') return '第 3 步 · 核对预览'
      return '第 4 步 · 执行结果'
    }
    return { settings: '设置', rules: '规则', records: '记录', search: '查找' }[page] ?? page
  }

  function button(label, cls, onclick, id) {
    const b = el('button', cls, label)
    b.type = 'button'
    if (id) b.id = id
    b.onclick = onclick
    return b
  }

  function coach(icon, title, text, actions = []) {
    const box = el('aside', 'vt-coach')
    box.append(el('span', 'vt-coach-icon', icon))
    const body = el('div', 'vt-coach-body')
    body.append(el('h3', undefined, title), el('p', undefined, text))
    if (actions.length) {
      const row = el('div', 'vt-coach-actions')
      for (const action of actions) row.append(button(action.label, 'btn btn-sm' + (action.primary ? ' btn-primary' : ''), action.onclick, action.id))
      body.append(row)
    }
    box.append(body)
    return box
  }

  function stepKey() {
    if (page === 'organize') return v.stage === 'preview' ? 'preview' : null
    if (page === 'settings' || page === 'rules' || page === 'collisions') return page
    return null
  }

  function currentSteps() {
    const key = stepKey()
    return key === 'preview' ? PREVIEW_STEPS : key === 'settings' ? SETTINGS_STEPS
      : key === 'rules' ? RULES_STEPS : key === 'collisions' ? COLLISION_STEPS : []
  }

  function positionPointer() {
    const pointer = document.getElementById('vt-pointer')
    const target = host.querySelector('.vt-focus')
    if (!pointer || !target || !open) return
    const rect = target.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) {
      pointer.style.display = 'none'
      return
    }
    pointer.style.display = 'block'
    pointer.classList.remove('below', 'side', 'side-left')
    const size = 22
    const tag = target.tagName
    const side = tag === 'INPUT' || tag === 'SELECT' || target.classList.contains('vt-toolbar') ||
      target.id === 'vt-model-actions' || target.id === 'vt-rule-exclusions'
    if (side) {
      if (window.innerWidth - rect.right > 36) {
        pointer.style.left = (rect.right + 8) + 'px'
        pointer.classList.add('side')
      } else {
        pointer.style.left = Math.max(4, rect.left - size - 8) + 'px'
        pointer.classList.add('side-left')
      }
      pointer.style.top = (rect.top + rect.height / 2 - size / 2) + 'px'
      return
    }
    pointer.style.left = Math.max(4, Math.min(window.innerWidth - size - 4, rect.left + rect.width / 2 - size / 2)) + 'px'
    if (rect.top > 96) {
      pointer.style.top = Math.max(66, rect.top - size - 4) + 'px'
    } else {
      pointer.style.top = Math.min(window.innerHeight - size - 8, rect.bottom + 5) + 'px'
      pointer.classList.add('below')
    }
  }

  function applyFocus() {
    const steps = currentSteps()
    if (!steps.length || v.modal || v.drawer) return
    const key = stepKey()
    const step = steps[Math.min(v.guideStep[key] ?? 0, steps.length - 1)]
    if (!step?.target) return
    const target = host.querySelector(step.target)
    if (!target) return
    target.classList.add('vt-pulse', 'vt-focus')
    const rect = target.getBoundingClientRect()
    if (rect.top < 74 || rect.bottom > window.innerHeight - 250) {
      target.scrollIntoView({ block: 'center' })
    }
    const pointer = el('div', 'vt-pointer')
    pointer.id = 'vt-pointer'
    pointer.setAttribute('aria-hidden', 'true')
    host.append(pointer)
    positionPointer()
    requestAnimationFrame(positionPointer)
  }

  function renderStepCoach(main, key) {
    const steps = key === 'preview' ? PREVIEW_STEPS : key === 'settings' ? SETTINGS_STEPS
      : key === 'collisions' ? COLLISION_STEPS : RULES_STEPS
    const idx = Math.min(v.guideStep[key] ?? 0, steps.length - 1)
    v.guideStep[key] = idx
    const step = steps[idx]
    const actions = []
    if (idx > 0) {
      actions.push({ label: '← 上一步', onclick: () => { v.guideStep[key] -= 1; render() }, id: 'vt-step-back-' + key })
    }
    if (key === 'preview' && idx === 1) {
      const pendingSelected = v.rows.some((row) => v.selected.has(row.id) && row.status === 'pending')
      if (!pendingSelected) {
        actions.push({
          label: '帮我勾选示例文件', onclick: () => { v.selected = new Set(['f1', 'f2']); v.filter = 'all'; render() },
          id: 'vt-step-select-example',
        })
      }
      actions.push({ label: '确认所选 →', primary: true, onclick: doConfirm, id: 'vt-step-next-preview' })
    } else if (key === 'preview' && idx === 3) {
      actions.push({ label: '打开同名处理页面 →', primary: true, onclick: openCollisions, id: 'vt-step-next-preview' })
      actions.push({ label: '跳过，直接执行 →', onclick: () => { v.guideStep.preview = 4; render() }, id: 'vt-step-skip-collisions' })
    } else if (idx < steps.length - 1) {
      actions.push({ label: '下一步 →', primary: true, onclick: () => { v.guideStep[key] += 1; render() }, id: 'vt-step-next-' + key })
    } else if (step.nextPage) {
      actions.push({
        label: step.nextPage === 'rules' ? '去规则页 →' : '回到整理模拟 →', primary: true,
        onclick: () => { page = step.nextPage; render() }, id: 'vt-step-next-' + key,
      })
    } else if (step.action === 'execute') {
      actions.push({ label: '打开确认执行', primary: true, onclick: () => openExecuteModal(), id: 'vt-step-next-' + key })
    } else if (step.action === 'apply-collision') {
      actions.push({ label: '应用勾选项并返回 →', primary: true, onclick: applyCollision, id: 'vt-step-next-' + key })
    }
    main.append(coach(step.icon, `${step.title}（${idx + 1}/${steps.length}）`, step.text, actions))
  }

  function renderHeader() {
    const header = el('header', 'vt-header')
    const brand = el('div', 'vt-brand')
    const logo = document.createElement('img')
    logo.src = '../../FolioMind-LOGO.ico'
    logo.alt = ''
    const brandText = el('div')
    brandText.append(el('strong', undefined, 'FolioMind'), el('small', undefined, '本地文件整理 · 虚拟演示'))
    brand.append(logo, brandText)
    const nav = el('nav', 'vt-nav')
    for (const [id, icon, label] of [['organize', '📁', '整理'], ['settings', '🧠', '设置'], ['rules', '📝', '规则'], ['records', '📋', '记录'], ['search', '🔍', '查找']]) {
      const active = page === id || (page === 'collisions' && id === 'organize')
      const tab = button(icon + ' ' + label, active ? 'is-active' : visited.has(id) ? 'vt-visited' : '', () => {
        visited.add(page)
        page = id
        render()
      }, 'vt-nav-' + id)
      nav.append(tab)
    }
    const progress = el('div', 'vt-progress', '虚拟整理 · ' + progressLabel())
    const exit = button('退出引导', 'btn btn-sm vt-exit', finish, 'vt-exit')
    header.append(brand, nav, progress, exit)
    return header
  }

  function totalTargets(rows) {
    return [...new Set(rows.map((row) => row.toDir))]
  }

  function confirmedRows() { return v.rows.filter((row) => row.status === 'confirmed') }

  function resetOrganize() {
    stopTimers()
    v = freshState()
    page = 'organize'
    lastRenderKey = ''
    render()
  }

  function startScan() {
    stopTimers()
    v.stage = 'scanning'
    v.scanPercent = 0
    v.scanPaused = false
    v.notice = ''
    v.modal = null
    v.drawer = null
    render()
    timer = setInterval(() => {
      if (!open || v.stage !== 'scanning') return stopTimers()
      if (v.scanPaused) return
      v.scanPercent = Math.min(100, v.scanPercent + 5)
      updateScanDom()
      if (v.scanPercent >= 100) {
        clearInterval(timer)
        timer = null
        const text = document.getElementById('vt-scan-text')
        if (text) text.textContent = '扫描完成：正在生成整理建议…'
        endTimer = setTimeout(() => {
          endTimer = null
          if (open && v.stage === 'scanning') {
            v.stage = 'preview'
            v.filter = 'all'
            v.category = 'all'
            v.guideStep.preview = 0
            render()
          }
        }, 350)
      }
    }, 45)
  }

  function updateScanDom() {
    const bar = document.getElementById('vt-scan-bar')
    const text = document.getElementById('vt-scan-text')
    const toggle = document.getElementById('vt-scan-toggle')
    if (bar) bar.style.width = v.scanPercent + '%'
    if (text) text.textContent = (v.scanPaused ? '已暂停：' : '扫描中（classifying）：') + v.scanPercent + '% · 匹配 ' + Math.min(5, Math.floor(v.scanPercent / 20)) + ' · 跳过 0 · 失败 0'
    if (toggle) toggle.textContent = v.scanPaused ? '继续' : '暂停'
  }

  function skipScan() {
    stopTimers()
    if (v.stage !== 'scanning') return
    v.stage = 'preview'
    v.filter = 'all'
    v.category = 'all'
    v.guideStep.preview = 0
    render()
  }

  function renderAuth(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '📁 STEP 1 · 选择范围与隐私'))
    if (v.picked) head.append(el('span', 'hint', '已选择 1 个整理目录'))
    card.append(head)
    if (!v.picked) {
      const row = el('div', 'row')
      row.append(button('选择目录…', 'btn btn-primary vt-pulse', () => {
        v.modal = { kind: 'picker', selected: v.pickedPath }
        render()
      }, 'vt-pick-dir'), el('span', 'hint', '可选择多个目录，扫描和预览不会改动原文件。'))
      card.append(row)
      card.append(el('p', 'hint', '尚未选择目录'))
      const opts = button('▸ 高级选项', 'btn btn-sm', () => { v.advanced = !v.advanced; render() }, 'vt-advanced')
      card.append(el('div', 'row', undefined))
      card.lastChild.append(opts)
      if (v.advanced) card.append(renderFileTypes())
      card.append(el('div', 'hint', '本次排除项（长期排除请前往「规则」页）'))
      const exRow = el('div', 'row')
      exRow.append(button('添加排除目录…', 'btn', () => {
        if (!v.exclusions.includes('D:\\课程资料\\旧资料')) v.exclusions.push('D:\\课程资料\\旧资料')
        render()
      }, 'vt-add-exclusion'), button('添加关键词', 'btn', () => {
        if (!v.exclusions.includes('关键词：草稿')) v.exclusions.push('关键词：草稿')
        render()
      }), button('添加后缀', 'btn', () => {
        if (!v.exclusions.includes('后缀：.tmp')) v.exclusions.push('后缀：.tmp')
        render()
      }))
      card.append(exRow)
      card.append(renderExclusions())
      const start = button('开始扫描', 'btn btn-primary', startScan, 'vt-scan')
      start.disabled = true
      const row2 = el('div', 'row')
      row2.style.marginTop = '14px'
      row2.append(start)
      card.append(row2)
    } else {
      const chips = el('div', 'row')
      const chip = el('span', 'vt-chip is-active', v.pickedPath)
      chips.append(chip, button('✕ 移除', 'btn btn-sm', () => { v.picked = false; v.stage = 'auth'; render() }, 'vt-remove-dir'))
      card.append(chips)
      const adv = button(v.advanced ? '▾ 高级选项（文件类型）' : '▸ 高级选项（文件类型）', 'btn btn-sm', () => { v.advanced = !v.advanced; render() }, 'vt-advanced')
      const advRow = el('div', 'row')
      advRow.style.marginTop = '10px'
      advRow.append(adv)
      card.append(advRow)
      if (v.advanced) card.append(renderFileTypes())
      card.append(el('p', 'hint', '本次排除项（长期排除请前往「规则」页）'))
      const exRow = el('div', 'row')
      exRow.append(button('添加排除目录…', 'btn', () => {
        if (!v.exclusions.includes('D:\\课程资料\\旧资料')) v.exclusions.push('D:\\课程资料\\旧资料')
        render()
      }, 'vt-add-exclusion'), button('添加关键词', 'btn', () => {
        if (!v.exclusions.includes('关键词：草稿')) v.exclusions.push('关键词：草稿')
        render()
      }), button('添加后缀', 'btn', () => {
        if (!v.exclusions.includes('后缀：.tmp')) v.exclusions.push('后缀：.tmp')
        render()
      }))
      card.append(exRow)
      card.append(renderExclusions())
      const start = button('开始扫描', 'btn btn-primary vt-pulse', startScan, 'vt-scan')
      const row2 = el('div', 'row')
      row2.style.marginTop = '14px'
      row2.append(start)
      card.append(row2)
    }
    main.append(card)
    if (v.notice) main.append(el('div', 'vt-message', v.notice))
    main.append(v.picked
      ? coach('⚙️', '第 1 步 · 选好目录后开始扫描', '已选目录显示在顶部。可以展开「高级选项」选择文件类型，也可以在「本次排除项」里排除目录、关键词或后缀。\n确认后点击「开始扫描」。', [
        { label: '开始扫描', primary: true, onclick: startScan, id: 'vt-coach-scan' },
      ])
      : coach('📁', '第 1 步 · 先选择要整理的目录', '点击「选择目录…」，会在虚拟的系统窗口里选择文件夹。这里只是模拟，不会读取或改动你电脑上的真实文件。\n也可以先点上方「🧠 设置」「📝 规则」看看新手引导。', [
        { label: '直接选择示例目录', primary: true, onclick: () => { v.picked = true; render() }, id: 'vt-pick-example' },
        { label: '先看设置页 →', onclick: () => { page = 'settings'; render() }, id: 'vt-auth-settings' },
        { label: '先看规则页 →', onclick: () => { page = 'rules'; render() }, id: 'vt-auth-rules' },
      ]))
  }

  function renderFileTypes() {
    const row = el('div', 'row')
    row.style.marginTop = '8px'
    for (const label of ['📄 文档', '🗜 压缩包', '🖼 图片', '🎬 视频']) {
      const labelNode = el('label', 'vt-check')
      const check = document.createElement('input')
      check.type = 'checkbox'
      check.checked = true
      labelNode.append(check, label)
      row.append(labelNode)
    }
    return row
  }

  function renderExclusions() {
    const row = el('div', 'row')
    row.style.marginTop = '8px'
    if (!v.exclusions.length) {
      row.append(el('span', 'hint', '暂无本次排除项'))
    } else {
      for (const item of v.exclusions) row.append(el('span', 'vt-chip', item))
    }
    return row
  }

  function renderScanning(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '🔍 STEP 2 · 分析文件'))
    card.append(head)
    const text = el('p', undefined, '扫描中（classifying）：0% · 匹配 0 · 跳过 0 · 失败 0')
    text.id = 'vt-scan-text'
    card.append(text)
    const progress = el('div', 'vt-scan-progress')
    const bar = el('span')
    bar.id = 'vt-scan-bar'
    bar.style.width = v.scanPercent + '%'
    progress.append(bar)
    card.append(progress)
    const row = el('div', 'row')
    row.append(button(v.scanPaused ? '继续' : '暂停', 'btn', () => {
      v.scanPaused = !v.scanPaused
      render()
    }, 'vt-scan-toggle'), button('取消扫描', 'btn btn-danger', () => {
      stopTimers()
      v.stage = 'auth'
      v.scanPercent = 0
      v.scanPaused = false
      render()
    }, 'vt-scan-cancel'))
    card.append(row)
    main.append(card)
    main.append(coach('🔍', '第 2 步 · 等待扫描完成', '进度条会显示枚举、解析与分类进度。可以点「暂停」「继续」或「取消扫描」。\n扫描只生成分类建议，不会移动或修改任何文件。', [
      { label: '跳过等待，直接看预览', onclick: skipScan, id: 'vt-skip-scan' },
    ]))
    updateScanDom()
  }

  function visibleRows() {
    const query = v.query.trim().toLowerCase()
    return v.rows.filter((row) => {
      if (v.category !== 'all' && row.category !== v.category) return false
      if (v.filter !== 'all') {
        if (v.filter === 'reviewed') return false
        if (row.status !== v.filter) return false
      }
      if (!query) return true
      return [row.name, row.fromDir, row.toDir, row.category].some((text) => text.toLowerCase().includes(query))
    })
  }

  function categoryCounts() {
    const counts = new Map()
    counts.set('all', v.rows.length)
    for (const row of v.rows) counts.set(row.category, (counts.get(row.category) ?? 0) + 1)
    return counts
  }

  function renderPreview(main) {
    const confirmed = confirmedRows()
    const excluded = v.rows.filter((row) => row.status === 'excluded').length
    const conflicts = v.rows.filter((row) => row.status === 'conflict').length
    const wrap = el('div', 'vt-grid')
    const aside = el('aside', 'vt-aside')
    aside.append(el('h2', undefined, '文件分类'))
    const counts = categoryCounts()
    const categories = [['all', '全部文件'], ...new Set(v.rows.map((row) => row.category)).values()].map((item) => Array.isArray(item) ? item : [item, item === '未归类' ? '未归类（需复核）' : item])
    for (const [key, label] of categories) {
      const catBtn = button('', 'category' + (v.category === key ? ' is-active' : ''), () => { v.category = key; render() }, 'vt-cat-' + key)
      catBtn.classList.toggle('is-active', v.category === key)
      catBtn.append(el('span', undefined, label), el('small', undefined, String(counts.get(key) ?? 0)))
      aside.append(catBtn)
    }
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    const h2 = el('h2')
    h2.append(el('span', 'step-chip', 'STEP 3'), document.createTextNode(' 整理预览'))
    head.append(h2, el('span', 'hint', `共 ${v.rows.length} 条 · 已确认 ${confirmed.length} · 已排除 ${excluded}`),
      button('重新选目录', 'btn', resetOrganize, 'vt-restart'))
    card.append(head)
    const searchRow = el('div', 'row')
    const search = document.createElement('input')
    search.type = 'search'
    search.placeholder = '在「本次整理」中搜索'
    search.value = v.query
    search.id = 'vt-search'
    search.onchange = () => { v.query = search.value; render() }
    searchRow.append(search, el('span', 'hint', '可以按文件名、路径或分类搜索'))
    card.append(searchRow)
    const filterRow = el('div', 'vt-toolbar')
    filterRow.id = 'vt-filter-row'
    filterRow.append(el('strong', undefined, '筛选'))
    for (const [key, label] of [['all', '全部'], ['pending', '待确认'], ['confirmed', '已确认'], ['conflict', '冲突'], ['reviewed', '已复核']]) {
      const count = key === 'all' ? v.rows.length : key === 'reviewed' ? 0 : v.rows.filter((row) => row.status === key).length
      const chip = button(`${label} ${count}`, 'vt-chip' + (v.filter === key ? ' is-active' : ''), () => { v.filter = key; render() }, 'vt-filter-' + key)
      filterRow.append(chip)
    }
    card.append(filterRow)
    const selectRow = el('div', 'vt-toolbar')
    selectRow.append(el('strong', undefined, '选择'))
    const selectVisible = () => visibleRows().filter((row) => row.status === 'pending' || row.status === 'confirmed')
    selectRow.append(
      button('☑ 全选', 'btn btn-sm', () => { for (const row of selectVisible()) v.selected.add(row.id); render() }, 'vt-select-all'),
      button('☐ 取消勾选', 'btn btn-sm', () => { v.selected.clear(); render() }, 'vt-clear-selection'),
      button('确认所选', 'btn btn-sm btn-primary', doConfirm, 'vt-confirm'),
      button('取消确认', 'btn btn-sm', () => {
        for (const row of v.rows) if (v.selected.has(row.id) && row.status === 'confirmed') row.status = 'pending'
        render()
      }, 'vt-unconfirm'),
      button('排除所选', 'btn btn-sm', () => {
        for (const row of v.rows) if (v.selected.has(row.id) && row.status === 'pending') row.status = 'excluded'
        v.selected.clear()
        render()
      }, 'vt-exclude'),
      button('批量改目录…', 'btn btn-sm btn-soft', () => {
        const ids = [...v.selected].map((id) => v.rows.find((row) => row.id === id)).filter(Boolean)
        if (!ids.length) return setNotice('请先勾选要改目录的文件。')
        v.modal = { kind: 'retarget', ids: ids.map((row) => row.id), selected: ids[0].toDir, batch: true }
        render()
      }, 'vt-retarget-selected'),
    )
    card.append(selectRow)
    const checkRow = el('div', 'vt-toolbar')
    checkRow.append(el('strong', undefined, '检查'),
      button(`同名检查 · 目标冲突 ${conflicts} 项`, 'btn btn-sm btn-danger', openCollisions, 'vt-conflicts'))
    card.append(checkRow)
    const runRow = el('div', 'vt-toolbar')
    runRow.append(el('strong', undefined, '整理'))
    const execute = button(`执行已确认文件（${confirmed.length} 个文件）`, 'btn btn-sm btn-primary', openExecuteModal, 'vt-execute')
    execute.disabled = confirmed.length === 0
    runRow.append(execute, button('删除本次整理', 'btn btn-sm btn-danger', () => setNotice('只删除本次整理的扫描建议与记录，不会删除任何用户文件。'), 'vt-delete'))
    card.append(runRow)
    if (v.notice) card.append(el('div', 'vt-message', v.notice))
    const header = el('div', 'vt-table-head')
    header.append(el('span'), el('span', undefined, '置信度'), el('span', undefined, '文件名 · 原目录 → 目标目录'), el('span', undefined, '状态'), el('span', undefined, '操作'))
    card.append(header)
    const rows = visibleRows()
    if (!rows.length) card.append(el('div', 'vt-empty', '当前筛选或搜索下没有文件，可以点上方筛选或搜索框回到全部文件。'))
    for (const row of rows) {
      const line = el('div', 'vt-row' + (v.selected.has(row.id) ? ' is-selected' : ''))
      const check = document.createElement('input')
      check.type = 'checkbox'
      check.checked = v.selected.has(row.id)
      check.disabled = row.status === 'conflict' || row.status === 'excluded'
      check.setAttribute('aria-label', '选择 ' + row.name)
      check.onchange = () => {
        if (check.checked) v.selected.add(row.id)
        else v.selected.delete(row.id)
        render()
      }
      const tier = el('span', 'vt-tag', row.tier)
      const move = el('div')
      move.append(el('div', 'vt-move-name', row.name))
      const route = el('div', 'vt-move-route')
      route.append(el('span', undefined, row.fromDir), el('span', undefined, '→'), el('span', 'vt-move-to', row.toDir))
      move.append(route)
      const status = el('span', 'vt-tag ' + row.status, STATUS[row.status] ?? row.status)
      const actions = el('div', 'vt-actions')
      actions.append(
        button('改目标…', 'btn btn-sm btn-primary', () => {
          v.modal = { kind: 'retarget', ids: [row.id], selected: row.toDir, batch: false }
          render()
        }, 'vt-retarget-' + row.id),
        button('依据', 'btn btn-sm', () => { v.drawer = row.id; render() }, 'vt-evidence-' + row.id),
      )
      line.append(check, tier, move, status, actions)
      card.append(line)
    }
    wrap.append(aside, card)
    main.append(wrap)
    renderStepCoach(main, 'preview')
    if (v.drawer) renderDrawer(main)
  }

  function doConfirm() {
    let count = 0
    for (const row of v.rows) {
      if (v.selected.has(row.id) && row.status === 'pending') {
        row.status = 'confirmed'
        count += 1
      }
    }
    if (!count) return setNotice('请先勾选要确认的待确认文件。')
    v.selected.clear()
    v.notice = `已确认 ${count} 份文件，可以点「执行已确认文件」进入确认执行。`
    if (page === 'organize' && v.stage === 'preview' && v.guideStep.preview === 1) v.guideStep.preview = 2
    render()
  }

  function openExecuteModal() {
    const rows = confirmedRows()
    if (!rows.length) return setNotice('还没有已确认的文件，请先勾选并点「确认所选」。')
    v.modal = { kind: 'execute', count: rows.length, targets: totalTargets(rows) }
    render()
  }

  function doExecute() {
    const rows = confirmedRows()
    if (!rows.length) return
    v.result = { items: rows.map((row) => ({ ...row, result: 'success' })), reverted: false }
    v.rows = v.rows.filter((row) => row.status !== 'confirmed')
    v.stage = 'result'
    v.modal = null
    v.drawer = null
    v.selected.clear()
    v.notice = ''
    render()
  }

  function renderDrawer(main) {
    const row = v.rows.find((item) => item.id === v.drawer)
    if (!row) { v.drawer = null; return }
    const drawer = el('aside', 'vt-drawer')
    drawer.append(el('h3', undefined, '依据 · ' + row.name))
    drawer.append(el('p', undefined, row.reason))
    drawer.append(el('p', 'hint', `原目录：${row.fromDir}\n目标目录：${row.toDir}\n置信档位：${row.tier}`))
    const actions = el('div', 'row')
    actions.style.marginTop = '14px'
    actions.append(
      button('改目标…', 'btn btn-sm btn-primary', () => {
        v.modal = { kind: 'retarget', ids: [row.id], selected: row.toDir, batch: false }
        v.drawer = null
        render()
      }),
      button('重命名', 'btn btn-sm', () => setNotice('虚拟演示：真实使用时可以在依据抽屉里修改文件名。')),
      button('排除此文件', 'btn btn-sm btn-danger', () => {
        row.status = 'excluded'
        v.drawer = null
        v.selected.delete(row.id)
        render()
      }),
      button('打开文件', 'btn btn-sm', () => setNotice('虚拟演示：真实使用时只会打开文件让你核对，不会自动修改。')),
      button('关闭', 'btn btn-sm', () => { v.drawer = null; render() }),
    )
    drawer.append(actions)
    main.append(drawer)
  }

  function renderResult(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    const h2 = el('h2')
    h2.append(el('span', 'step-chip', 'STEP 4'), document.createTextNode(' 执行结果'))
    head.append(h2, el('span', 'hint', '执行结束，请核对结果。'))
    card.append(head)
    const tiles = el('div', 'vt-tiles')
    const okTile = el('div', 'vt-tile')
    okTile.append(el('b', undefined, String(v.result.items.length)), el('span', undefined, '成功'))
    const failTile = el('div', 'vt-tile fail')
    failTile.append(el('b', undefined, '0'), el('span', undefined, '失败'))
    tiles.append(okTile, failTile)
    card.append(tiles)
    const remaining = v.rows.filter((row) => row.status === 'pending' || row.status === 'conflict').length
    const buttons = el('div', 'row')
    buttons.append(
      button(`继续整理（剩余 ${remaining} 份）`, 'btn btn-primary', () => {
        if (!remaining) return setNotice('全部文件已整理完成，可以开始下一轮整理。')
        v.stage = 'preview'
        v.filter = 'all'
        v.guideStep.preview = 0
        v.notice = '已回到整理预览，可以继续核对剩余文件。'
        render()
      }, 'vt-continue'),
      button('开始下一轮整理', 'btn', () => setNotice('真实使用时这里会回到授权页，选择新的目录开始下一轮。'), 'vt-new-round'),
    )
    card.append(buttons)
    if (v.notice) card.append(el('div', 'vt-message', v.notice))
    const header = el('div', 'vt-table-head')
    header.append(el('span'), el('span', undefined, '结果'), el('span', undefined, '文件 · 原路径 → 目标路径'), el('span', undefined, '状态'), el('span', undefined, '操作'))
    card.append(header)
    for (const row of v.result.items) {
      const line = el('div', 'vt-row')
      const check = el('span')
      const resultTag = el('span', 'vt-tag ok', v.result.reverted ? '已撤销' : '成功')
      const move = el('div')
      move.append(el('div', 'vt-move-name', row.name))
      const route = el('div', 'vt-move-route')
      route.append(el('span', undefined, row.fromDir), el('span', undefined, '→'), el('span', 'vt-move-to', row.toDir))
      move.append(route)
      const status = el('span', 'vt-tag ' + (v.result.reverted ? 'excluded' : 'ok'), v.result.reverted ? '已还原' : '成功')
      const actions = el('div', 'vt-actions')
      actions.append(button('定位', 'btn btn-sm', () => setNotice('虚拟演示：真实使用时会在文件资源管理器中定位文件。')))
      line.append(check, resultTag, move, status, actions)
      card.append(line)
    }
    const revertRow = el('div', 'row')
    revertRow.style.marginTop = '16px'
    revertRow.append(
      button('撤销所选批次', 'btn btn-danger', () => {
        v.result.reverted = true
        v.notice = `已撤销 ${v.result.items.length} 项，空出来的分类目录已自动清理；被修改或被占用的项不会覆盖。`
        render()
      }, 'vt-revert'),
      button('仅撤销本批可恢复项', 'btn', () => {
        v.result.reverted = true
        v.notice = '仅撤销可恢复项；被修改或被占用的文件会跳过并说明原因。'
        render()
      }, 'vt-revert-safe'),
      el('span', 'hint', '撤销前会确认范围；被修改或被占用的项标「不可恢复」，绝不覆盖'),
    )
    card.append(revertRow)
    main.append(card)
    main.append(coach('🎉', '第 4 步 · 执行结果', '刚才点击「确认执行」的真实动作就是这样：文件移动到目标目录，执行结果逐条记录。\n• 继续整理：未完成时返回预览继续核对剩余文件；开始下一轮整理：回到授权页。\n• 撤销所选批次 / 仅撤销本批可恢复项：安全还原成功项，空分类目录会自动清理。', [
      { label: '完成引导', primary: true, onclick: finish, id: 'vt-done' },
      { label: '再演示一次', onclick: resetOrganize, id: 'vt-again' },
      { label: '看看记录页', onclick: () => { page = 'records'; render() }, id: 'vt-go-records' },
    ]))
  }

  function openCollisions() {
    page = 'collisions'
    v.guideStep.collisions = 0
    v.modal = null
    v.drawer = null
    v.notice = ''
    render()
  }

  function applyCollision() {
    const conflict = v.rows.find((row) => row.status === 'conflict')
    if (!conflict) {
      page = 'organize'
      v.guideStep.preview = 4
      v.notice = '没有待处理的目标冲突，可以继续执行已确认文件。'
      render()
      return
    }
    if (v.collisionStrategy === 'keepBoth') {
      conflict.name = conflict.name.replace(/(\.[^.]+)$/, '_2$1')
      conflict.status = 'pending'
      conflict.reason = '同名冲突已处理：保留两份并自动改名。'
      v.notice = `同名冲突已处理：保留两份并自动改名为「${conflict.name}」。`
    } else {
      conflict.status = 'excluded'
      conflict.reason = '同名冲突已处理：当前文件保留在原地，不参与移动。'
      v.notice = '同名冲突已处理：当前文件保留在原地，不参与移动。'
    }
    page = 'organize'
    v.stage = 'preview'
    v.filter = 'all'
    v.category = 'all'
    v.guideStep.preview = 4
    v.modal = null
    v.drawer = null
    render()
  }

  function renderCollisionsPage(main) {
    const conflicts = v.rows.filter((row) => row.status === 'conflict')
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    const tabs = el('div', 'row')
    tabs.append(
      button(`目标冲突（${conflicts.length} 项）`, 'btn btn-sm btn-primary', () => {}, 'vt-collision-tab'),
      button('其他同名 · 可选核对（0 组）', 'btn btn-sm', () => setNotice('虚拟演示：这里只展示目标冲突，其他同名分组在实际应用里默认折叠，可按需核对。'), 'vt-related-tab'),
    )
    head.append(tabs, el('span', 'vt-chip', v.pickedPath))
    card.append(head)
    const conflict = conflicts[0]
    const toolbar = el('div', 'vt-toolbar')
    const policySelect = document.createElement('select')
    policySelect.id = 'vt-collision-policy'
    policySelect.append(new Option('批量选择策略', ''), new Option('保留两份并改名', 'keepBoth'), new Option('保留并留在原地', 'skipFile'))
    policySelect.value = ''
    policySelect.onchange = () => {
      if (!policySelect.value) return
      v.collisionStrategy = policySelect.value
      v.notice = '已为勾选项批量选择处理策略，确认后点「应用勾选项」。'
      render()
    }
    const allLabel = el('label', 'vt-check')
    const allCheck = document.createElement('input')
    allCheck.type = 'checkbox'
    allCheck.checked = true
    allCheck.id = 'vt-collision-all'
    allLabel.append(allCheck, '全选')
    toolbar.append(
      button('← 返回整理预览', 'btn btn-sm', () => { page = 'organize'; v.notice = ''; render() }, 'vt-collision-back'),
      allLabel,
      el('span', 'hint', '已选 1 项'),
      button('改目标目录', 'btn btn-sm', () => {
        if (!conflict) return setNotice('当前没有待处理的目标冲突。')
        v.modal = { kind: 'retarget', ids: [conflict.id], selected: conflict.toDir, batch: false }
        render()
      }, 'vt-collision-move'),
      policySelect,
      button('应用勾选项', 'btn btn-sm btn-primary', applyCollision, 'vt-collision-apply'),
      el('span', 'hint', '同名处理完成前不会移动任何文件'),
    )
    card.append(toolbar)
    const header = el('div', 'vt-collision-row')
    header.style.color = 'var(--muted)'
    header.style.fontWeight = '600'
    header.append(el('span'), el('span', undefined, '文件与同名路径'), el('span', undefined, '处理方式'))
    card.append(header)
    if (!conflict) {
      card.append(el('div', 'vt-empty', '当前没有待处理的目标冲突。可以返回整理预览继续核对文件。'))
    } else {
      const row = el('div', 'vt-collision-row')
      row.id = 'vt-collision-row'
      const check = document.createElement('input')
      check.type = 'checkbox'
      check.checked = true
      check.setAttribute('aria-label', '选择 ' + conflict.name)
      const move = el('div')
      move.append(el('div', 'vt-move-name', conflict.name))
      const route = el('div', 'vt-move-route')
      route.append(el('span', undefined, conflict.fromDir), el('span', undefined, '→'),
        el('span', 'vt-move-to', conflict.toDir + ' / ' + conflict.name))
      move.append(route)
      const controls = el('div', 'vt-collision-controls')
      const strategy = document.createElement('select')
      strategy.id = 'vt-collision-strategy'
      strategy.append(new Option('保留并留在原地', 'skipFile'), new Option('保留两份并改名', 'keepBoth'))
      strategy.value = v.collisionStrategy
      strategy.onchange = () => { v.collisionStrategy = strategy.value; render() }
      const hint = el('span', 'hint', v.collisionStrategy === 'keepBoth' ? '默认保留一份原名，其余自动编号' : '当前文件保留在原来的文件夹，不参与移动')
      controls.append(
        button('对比预览', 'btn btn-sm btn-primary', () => { v.modal = { kind: 'compare' }; v.notice = ''; render() }, 'vt-collision-compare'),
        strategy,
        button('自定义重命名', 'btn btn-sm', () => setNotice('虚拟演示：真实使用时可以在这里为冲突文件输入自定义名字。'), 'vt-collision-rename'),
        hint,
      )
      row.append(check, move, controls)
      card.append(row)
    }
    if (v.notice) card.append(el('div', 'vt-message', v.notice))
    main.append(card)
    renderStepCoach(main, 'collisions')
  }

  function renderModal() {
    const modal = v.modal
    if (!modal) return null
    const backdrop = el('div', 'vt-modal-backdrop')
    const box = el('div', 'vt-modal')
    if (modal.kind === 'picker') {
      box.append(el('h3', undefined, '📂 选择要整理的目录'))
      const picker = el('div', 'vt-picker')
      for (const path of ['D:\\课程资料', 'D:\\桌面\\待整理', 'D:\\下载']) {
        const option = button('📁 ' + path, modal.selected === path ? 'is-active' : '', () => {
          v.modal = { kind: 'picker', selected: path }
          render()
        })
        picker.append(option)
      }
      box.append(picker, el('p', 'hint', '这里模拟系统文件夹选择窗口，只会选中一个示例目录。'))
      const actions = el('div', 'vt-modal-actions')
      actions.append(
        button('取消', 'btn', () => { v.modal = null; render() }),
        button('选择文件夹', 'btn btn-primary', () => {
          v.pickedPath = modal.selected
          v.picked = true
          v.modal = null
          render()
        }, 'vt-pick-confirm'),
      )
      box.append(actions)
    } else if (modal.kind === 'retarget') {
      box.append(el('h3', undefined, modal.batch ? `批量改目录（${modal.ids.length} 个文件）` : '更改分类目录'))
      const picker = el('div', 'vt-picker')
      for (const target of TARGETS) {
        picker.append(button('🗂 ' + target, modal.selected === target ? 'is-active' : '', () => {
          v.modal = { ...modal, selected: target }
          render()
        }))
      }
      box.append(picker)
      const actions = el('div', 'vt-modal-actions')
      actions.append(
        button('取消', 'btn', () => { v.modal = null; render() }),
        button('更新整理预览', 'btn btn-primary', () => {
          for (const row of v.rows) if (modal.ids.includes(row.id)) {
            row.toDir = modal.selected
            row.category = modal.selected === '未归类' ? '未归类' : modal.selected.split(' › ')[0]
          }
          v.modal = null
          v.notice = '目标目录已更新，执行前仍会再次确认。'
          render()
        }, 'vt-retarget-confirm'),
      )
      box.append(actions)
    } else if (modal.kind === 'execute') {
      box.append(el('h3', undefined, '确认执行移动？'))
      box.append(el('p', undefined, `将移动 ${modal.count} 个文件到 ${modal.targets.length} 个目标目录：`))
      for (const target of modal.targets) box.append(el('p', 'hint', 'D:\\课程资料\\' + target.replaceAll(' › ', '\\')))
      box.append(el('p', 'hint', '每条都会先写事务日志，再移动并校验哈希；撤销窗口 24 小时。被修改或被占用的文件将被标记为不可恢复，绝不覆盖。'))
      const actions = el('div', 'vt-modal-actions')
      actions.append(
        button('取消', 'btn', () => { v.modal = null; render() }),
        button('确认执行', 'btn btn-primary', doExecute, 'vt-confirm-exec'),
      )
      box.append(actions)
    } else if (modal.kind === 'compare') {
      box.style.width = 'min(780px,94vw)'
      box.append(el('h3', undefined, '同名文件对比'))
      box.append(el('p', 'hint', '左右并排查看两份文件，确认是同一份文件还是不同版本，再决定怎么处理。'))
      const grid = el('div', 'vt-compare-grid')
      const left = el('div', 'vt-compare-card')
      left.append(el('h4', undefined, '📁 目标目录已有文件'), el('strong', undefined, '规章制度 › 通知公告 / 通知公告.docx'),
        el('span', 'hint', '12 KB · 修改时间 2026-11-02'), el('div', 'vt-compare-text', '关于期末考试安排的通知\n\n各教学单位：\n现将本学期期末考试安排通知如下……'))
      const right = el('div', 'vt-compare-card')
      right.append(el('h4', undefined, '📄 本次将要移动的文件'), el('strong', undefined, '旧资料 / 通知公告.docx'),
        el('span', 'hint', '9 KB · 修改时间 2026-12-08'), el('div', 'vt-compare-text', '关于期末考试安排的通知（修订）\n\n各教学单位：\n结合最新安排，现补充修订如下……'))
      grid.append(left, right)
      box.append(grid)
      box.append(el('p', 'hint', '「保留两份并改名」会自动给其中一份加编号；「保留并留在原地」让当前文件不动。无论选哪种都不会静默覆盖。'))
      const actions = el('div', 'vt-modal-actions')
      actions.append(
        button('返回处理', 'btn', () => { v.modal = null; render() }, 'vt-compare-back'),
        button('保留并留在原地', 'btn', () => {
          v.collisionStrategy = 'skipFile'
          v.modal = null
          v.notice = '已选择：保留并留在原地。确认后点「应用勾选项」。'
          render()
        }, 'vt-compare-skip'),
        button('保留两份并改名', 'btn btn-primary', () => {
          v.collisionStrategy = 'keepBoth'
          v.modal = null
          v.notice = '已选择：保留两份并改名（自动编号）。确认后点「应用勾选项」。'
          render()
        }, 'vt-compare-keep-both'),
      )
      box.append(actions)
    }
    backdrop.append(box)
    return backdrop
  }

  function renderSettings(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '设置'), el('span', 'hint', '首次使用先看这里'))
    card.append(head)
    const form = el('div', 'vt-form')
    const field = (label, control) => { const wrap = el('label'); wrap.append(el('span', undefined, label), control); return wrap }
    const provider = document.createElement('select')
    provider.id = 'vt-model-source'
    provider.append(new Option('本地规则（不联网，默认）', 'rules'), new Option('本地模型（Ollama / LM Studio，本机）', 'local'))
    provider.value = v.settingsDetected ? 'local' : 'rules'
    const baseUrl = document.createElement('input')
    baseUrl.placeholder = 'http://127.0.0.1:11434/v1'
    baseUrl.value = v.settingsDetected ? 'http://127.0.0.1:11434/v1' : ''
    const modelName = document.createElement('input')
    modelName.placeholder = 'qwen2.5:7b'
    modelName.value = v.settingsDetected ? 'qwen2.5:7b' : ''
    form.append(field('模型来源', provider), field('本机服务地址', baseUrl), field('模型名', modelName))
    card.append(form)
    const row = el('div', 'row')
    row.id = 'vt-model-actions'
    row.style.marginTop = '14px'
    row.append(
      button('保存模型配置', 'btn btn-primary', () => { v.settingsNotice = '模型配置已保存（虚拟演示）。'; render() }),
      button('检测本机模型', 'btn', () => {
        v.settingsDetected = true
        v.settingsNotice = '已发现本机服务：http://127.0.0.1:11434/v1 → qwen2.5:7b（已自动保存，无需再点保存）。'
        if (v.guideStep.settings === 1) v.guideStep.settings = 2
        render()
      }, 'vt-detect-model'),
      button('测试连接', 'btn', () => { v.settingsNotice = '连接正常（42 ms）。'; render() }),
      button('查看发送预览', 'btn', () => { v.settingsNotice = '发送前只会展示文件名、相对路径、文件类型和有限正文片段。'; render() }),
    )
    card.append(row)
    if (v.settingsNotice) card.append(el('div', 'vt-message', v.settingsNotice))
    main.append(card)
    renderStepCoach(main, 'settings')
  }

  function renderRules(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '规则与偏好'))
    card.append(head)
    const form = el('div', 'vt-form')
    const field = (label, control) => { const wrap = el('label'); wrap.append(el('span', undefined, label), control); return wrap }
    const batch = document.createElement('input')
    batch.id = 'vt-rule-batch'
    batch.value = '100'
    const template = document.createElement('input')
    template.id = 'vt-rule-template'
    template.value = '{name}_{n}{ext}'
    form.append(field('单批上限（每次执行最多移动文件数，100–10000）', batch), field('重命名模板（含 {name}{n}{ext}）', template))
    card.append(form)
    card.append(el('p', 'hint', '单批上限表示一次点击「执行已确认文件」最多处理多少个文件，不是文件大小；超过上限的文件会留在预览中，下一次继续处理。'))
    const checkLabel = el('label', 'vt-checkline')
    checkLabel.id = 'vt-rule-rename'
    const check = document.createElement('input')
    check.type = 'checkbox'
    checkLabel.append(check, '根据正文关键词自动生成文件名')
    card.append(checkLabel)
    const row = el('div', 'row')
    row.style.marginTop = '12px'
    row.append(button('保存规则', 'btn btn-primary', () => { v.rulesNotice = '规则已保存（虚拟演示）。单批上限会限制每次执行的文件数。'; render() }))
    card.append(row)
    card.append(el('h3', undefined, '长期排除名单'))
    const ex = el('div', 'row')
    ex.append(el('span', 'vt-chip', '目录：D:\\课程资料\\旧资料'), el('span', 'vt-chip', '关键词：草稿'), el('span', 'vt-chip', '后缀：.tmp'))
    card.append(ex)
    const addRow = el('div', 'row')
    addRow.id = 'vt-rule-exclusions'
    const keywordInput = document.createElement('input')
    keywordInput.placeholder = '关键词，例如：草稿'
    keywordInput.style.flex = '1'
    keywordInput.style.minWidth = '130px'
    const suffixInput = document.createElement('input')
    suffixInput.placeholder = '后缀，例如：.tmp'
    suffixInput.style.flex = '1'
    suffixInput.style.minWidth = '120px'
    const addKeyword = () => {
      v.rulesNotice = '关键词「' + (keywordInput.value.trim() || '草稿') + '」已自动保存。'
      render()
    }
    const addSuffix = () => {
      v.rulesNotice = '后缀「' + (suffixInput.value.trim() || '.tmp') + '」已自动保存。'
      render()
    }
    keywordInput.onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); addKeyword() } }
    suffixInput.onkeydown = (event) => { if (event.key === 'Enter') { event.preventDefault(); addSuffix() } }
    addRow.append(
      button('选择目录…', 'btn btn-sm', () => {
        v.rulesNotice = '选择目录后会立刻加入长期排除名单并自动保存，不需要再点保存。'
        render()
      }),
      keywordInput,
      button('添加关键词', 'btn btn-sm', addKeyword),
      suffixInput,
      button('添加后缀', 'btn btn-sm', addSuffix),
    )
    card.append(addRow)
    card.append(el('p', 'hint', '选择目录即添加；关键词/后缀输入后按回车或点按钮即自动保存'))
    if (v.rulesNotice) card.append(el('div', 'vt-message', v.rulesNotice))
    main.append(card)
    renderStepCoach(main, 'rules')
  }

  function renderRecords(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '记录与恢复'))
    card.append(head)
    const tabs = el('div', 'row')
    for (const label of ['全部', '已完成', '部分失败', '已撤销', '已取消']) tabs.append(el('span', 'vt-chip' + (label === '全部' ? ' is-active' : ''), label))
    card.append(tabs)
    const task = el('div', 'vt-row')
    task.style.gridTemplateColumns = 'minmax(0,1fr) auto'
    task.style.marginTop = '10px'
    task.append(el('span', undefined, 'D:\\课程资料 · 5 个文件 · 已完成'), button('查看变更清单', 'btn btn-sm', () => { v.recordsNotice = '这是虚拟变更清单：原路径 → 目标路径逐条可核对。'; render() }))
    card.append(task)
    const detail = el('div')
    detail.style.marginTop = '14px'
    detail.append(el('h3', undefined, '变更清单 · D:\\课程资料'))
    for (const row of sampleRows().filter((item) => item.status === 'pending').slice(0, 3)) {
      const line = el('div', 'vt-row')
      line.style.gridTemplateColumns = 'minmax(0,1fr) 80px 90px'
      line.append(el('span', undefined, row.name + '　' + row.fromDir + ' → ' + row.toDir), el('span', 'vt-tag ok', '成功'),
        button('撤销这批', 'btn btn-sm btn-danger', () => { v.recordsNotice = '已撤销这一批成功项，空出来的分类目录会自动清理；被修改或被占用的项不可恢复，绝不覆盖。'; render() }))
      detail.append(line)
    }
    card.append(detail)
    if (v.recordsNotice) card.append(el('div', 'vt-message', v.recordsNotice))
    main.append(card)
    main.append(coach('📋', '记录页 · 回看整理与撤销', '每次整理完成后，这里按状态保留任务：点「查看变更清单」核对每个文件的原路径 → 目标路径和结果。\n需要还原时点击「撤销这批」；被修改或被占用的文件会标为不可恢复，绝不覆盖。', [
      { label: '回到整理模拟 →', primary: true, onclick: () => { page = 'organize'; render() }, id: 'vt-back-organize' },
    ]))
  }

  function renderSearch(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '本地文件助手'))
    card.append(head)
    const scopes = el('div', 'row')
    scopes.append(el('span', 'vt-chip is-active', '已整理记录'), el('span', 'vt-chip', '已授权索引目录'))
    card.append(scopes)
    const sample = el('div')
    sample.style.marginTop = '14px'
    sample.append(el('p', 'hint', '试试输入：「帮我找一份和演出安排有关的文件」，再继续追问「只看 PDF」「只看今年的」。'))
    const result = el('div', 'vt-row')
    result.style.gridTemplateColumns = 'minmax(0,1fr) 120px'
    result.append(el('span', undefined, '📄 演出安排.pdf　→　教学相关 › 演出安排'), el('span', 'vt-tag ok', '匹配'))
    sample.append(result)
    card.append(sample)
    if (v.notice) card.append(el('div', 'vt-message', v.notice))
    main.append(card)
    main.append(coach('🔍', '查找页 · 忘了文件名也能搜', '选择范围后输入描述，例如「帮我找一份和演出安排有关的文件」，还可以继续追问「只看 PDF」「只看今年的」。\n模型不可用时也会用本地规则理解追问；要搜索其他目录，先在「已授权索引目录」里建立索引。', [
      { label: '回到整理模拟 →', primary: true, onclick: () => { page = 'organize'; render() }, id: 'vt-back-organize' },
    ]))
  }

  function render() {
    if (!open) return
    const previousScroll = host.scrollTop
    const key = page + ':' + (page === 'organize' ? v.stage : '')
    host.replaceChildren(renderHeader())
    const main = el('main', 'vt-main')
    if (page === 'organize') {
      if (v.stage === 'auth') renderAuth(main)
      else if (v.stage === 'scanning') renderScanning(main)
      else if (v.stage === 'preview') renderPreview(main)
      else renderResult(main)
    } else if (page === 'settings') renderSettings(main)
    else if (page === 'rules') renderRules(main)
    else if (page === 'collisions') renderCollisionsPage(main)
    else if (page === 'records') renderRecords(main)
    else renderSearch(main)
    host.append(main)
    const modal = renderModal()
    if (modal) host.append(modal)
    host.scrollTop = key === lastRenderKey ? previousScroll : 0
    lastRenderKey = key
    applyFocus()
  }

  host.addEventListener('scroll', () => { if (open) positionPointer() }, { passive: true })
  window.addEventListener('resize', () => { if (open) positionPointer() })
  $('guide-replay').onclick = openTour
  let seen = false
  try { seen = localStorage.getItem(KEY) === '1' } catch { /* 使用首次启动流程 */ }
  if (!seen) openTour()
}
setupGuide()
