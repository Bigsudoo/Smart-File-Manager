// 全屏虚拟整理引导：只演示界面与流程，不读取或改动任何真实文件。
function setupGuide() {
  const KEY = 'folio.guide.seen'
  const host = $('virtual-tour')
  let open = false
  // 复用页面结构，不复制事件处理器。引导内只写示例状态。
  function template(selector) {
    const node = document.querySelector(selector).cloneNode(true)
    node.hidden = false
    node.classList.remove('page')
    if (node.id) node.id = 'vt-' + node.id
    for (const child of node.querySelectorAll('[id]')) child.id = 'vt-' + child.id
    for (const input of node.querySelectorAll('input')) input.value = input.defaultValue
    for (const input of node.querySelectorAll('[name]')) input.name = 'vt-' + input.name
    return node
  }
  const templates = {
    auth: template('#auth-card'),
    settings: template('.page[data-page=settings]'),
    search: template('.page[data-page=search]'),
    rules: template('.page[data-page=rules]'),
  }
  let returnFocus

  let page = 'organize'
  let timer = null
  let endTimer = null
  let v = null
  let lastRenderKey = ''

  const TARGETS = ['学术科研 › 实验报告', '财务与税务 › 财务报表', '规章制度 › 通知公告', '未归类']
  const STATUS = { pending: '待确认', confirmed: '已确认', conflict: '同名冲突', excluded: '已排除' }
  const PREVIEW_STEPS = [
    { target: '#vt-filter-row', title: '整理预览 · 缩小列表范围',
      text: '从左侧选择分类，或按文件名、路径搜索。点「需复核」查看需要人工判断的建议，再点「依据」了解原因。' },
    { target: '#vt-confirm', title: '整理预览 · 勾选并确认所选',
      text: '先勾选要整理的文件，再点「确认所选」。「☑ 全选」勾选当前列表，「☐ 取消勾选」清空选择。确认后文件才进入待执行。' },
    { target: '#vt-retarget-selected', title: '整理预览 · 调整或排除',
      text: '「取消确认」把已确认项撤回待确认；「排除所选」让文件留在原地不参与执行；「批量改目录…」给勾选文件统一更换目标目录。' },
    { target: '#vt-conflicts', title: '整理预览 · 同名检查与文件行',
      text: '点「同名检查」处理重名冲突，可对比预览后选择保留两份并改名或留在原地。\n每行的「改目标…」改这一条的目标目录；「依据」打开右侧抽屉看分类理由，抽屉里还能重命名、排除或打开文件。' },
    { target: '#vt-execute', title: '整理预览 · 执行已确认文件',
      text: '点「执行已确认文件」查看目标目录，再点「模拟移动」体验执行结果。实际整理时，只有点击「确认执行」后才会移动文件。', action: 'execute' },
  ]
  const SETTINGS_STEPS = [
    { target: '#vt-model-source', title: '设置 · 选择分析方式',
      text: '默认使用本地规则。启用本地模型后，规则难以判断的文件会交给模型处理。你还可以在「界面外观」预览深色或浅色。' },
    { target: '#vt-detect-model', title: '设置 · 检测本机模型',
      text: '点「检测本机模型」，发现可用服务后会自动保存并切换为本地模型，不需要再点「保存模型配置」。' },
    { target: '#vt-model-actions', title: '设置 · 其他配置操作',
      text: '「运行状态」可查看服务是否可用，展开诊断数据可查看详情。「测试连接」检查服务是否可达；「查看发送预览」查看会发给模型的文件名、路径、类型和有限正文片段。', nextPage: 'rules' },
  ]
  const RULES_STEPS = [
    { target: '#vt-rule-template', title: '规则 · 重命名模板与正文改名',
      text: '同名冲突自动改名会使用这里的模板（必须保留 {name}{n}{ext}）。\n开启正文改名后，可在预览中核对建议文件名。' },
    { target: '#vt-rule-exclusions', title: '规则 · 长期排除名单',
      text: '点「选择目录…」选中的目录会立即加入并自动保存，不需要再点保存；关键词或后缀输入后按回车也会自动保存。被排除的内容在扫描时会跳过。', nextPage: 'organize' },
  ]
  const COLLISION_STEPS = [
    { target: '#vt-collision-row', title: '同名处理 · 查看冲突与两种策略',
      text: '目标目录已有同名文件时，冲突会列在这里。\n先点「对比预览」左右比较两份内容；「改目标目录」可以换个目标。处理方式可选「保留并留在原地」（当前文件不动）或「保留两份并改名」（自动编号）；需要自己起名就点「自定义重命名」。' },
    { target: '#vt-collision-apply', title: '同名处理 · 批量策略与应用',
      text: '上方可以「全选」、用「批量选择策略」统一设置；确认后点「应用勾选项」。\n应用完成会回到整理预览，文件一份都不会丢；随时可点「返回整理预览」。', action: 'apply-collision' },
  ]

  function sampleRows() {
    return [
      { id: 'f1', name: '实验报告.pdf', fromDir: '课程资料', toDir: '学术科研 › 实验报告', tier: '依据充分', status: 'pending', category: '学术科研',
        reason: '正文包含实验目的、实验步骤和实验结论，用途明确。' },
      { id: 'f2', name: '财务报表.md', fromDir: '财务报表', toDir: '财务与税务 › 财务报表', tier: '依据一般', status: 'pending', category: '财务与税务',
        reason: '文件名指向财务报表，正文可读但缺少独立佐证。' },
      { id: 'f3', name: '通知公告.docx', fromDir: '通知公告', toDir: '规章制度 › 通知公告', tier: '依据充分', status: 'pending', category: '规章制度',
        reason: '正文包含发布部门、通知事项和生效日期。' },
      { id: 'f4', name: '通知公告.docx', fromDir: '旧资料', toDir: '规章制度 › 通知公告', tier: '需复核', status: 'conflict', category: '规章制度',
        reason: '与另一份同名文件指向同一目标目录，请先处理同名冲突。' },
      { id: 'f5', name: '扫描件.pdf', fromDir: '下载', toDir: '未归类', tier: '需复核', status: 'pending', category: '未归类',
        reason: '扫描件正文无法提取，暂时保留在「未归类」，可以改目标或打开核对。' },
      ...[['image', '照片.png', '图片'], ['archive', '备份.zip', '压缩包'], ['video', '片段.mp4', '视频']]
        .map(([id, name, leaf]) => ({
          id, name, type: id, fromDir: '下载', category: '其他资料', toDir: '其他资料 › ' + leaf,
          tier: '依据一般', status: 'pending', reason: '按文件类型归档，未依据内容判断。',
        })),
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
      selected: new Set(),
      rows: sampleRows(),
      modal: null,
      drawer: null,
      notice: '',
      settingsNotice: '',
      theme: $('theme-choice').value,
      provider: 'rules',
      modelName: '',
      modelBaseUrl: '',
      template: '{name}_{n}{ext}',
      rename: false,
      ruleType: 'dir',
      rules: [],
      types: new Set(['document', 'archive', 'image', 'video']),
      excludeOpen: false,
      batches: [],
      historyExample: { root: 'D:\\示例记录', items: sampleRows().slice(0, 2), changedId: 'f2' },
      result: null,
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
    returnFocus = document.activeElement
    open = true
    page = 'organize'
    v = freshState()
    lastRenderKey = ''
    host.hidden = false
    host.setAttribute('aria-hidden', 'false')
    document.body.style.overflow = 'hidden'
    const app = document.querySelector('.app')
    if (app) app.inert = true
    const welcome = el('section', 'vt-welcome')
    welcome.setAttribute('role', 'dialog')
    welcome.setAttribute('aria-modal', 'true')
    welcome.setAttribute('aria-labelledby', 'vt-welcome-title')
    welcome.setAttribute('aria-describedby', 'vt-welcome-info')
    const art = el('img')
    art.src = './folder.svg'
    art.alt = ''
    const title = el('h1', '', '新手引导')
    title.id = 'vt-welcome-title'
    const info = el('p', '', '用示例文件练习分类、移动和撤销。')
    info.id = 'vt-welcome-info'
    info.append(el('br'), el('strong', '', '不会读取或移动你的文件，也不会更改实际设置。'))
    const start = button('开始练习', 'btn btn-primary', () => {
      render()
      $('vt-pick-dir').focus({ preventScroll: true })
    }, 'vt-start')
    welcome.append(art, title, info, start, button('跳过引导', 'btn', finish, 'vt-exit'))
    host.replaceChildren(welcome)
    start.focus()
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
    delete host.dataset.theme
    returnFocus?.focus({ preventScroll: true })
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

  function coach(title, text, actions = []) {
    const box = el('aside', 'vt-coach')
    box.setAttribute('aria-live', 'polite')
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
    const bounds = host.querySelector('.vt-main').getBoundingClientRect()
    if (!rect.width || rect.bottom > bounds.bottom || rect.top < bounds.top) {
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
    target.classList.add('vt-focus')
    const rect = target.getBoundingClientRect()
    const bounds = host.querySelector('.vt-main').getBoundingClientRect()
    if (rect.top < bounds.top + 26 || rect.bottom > bounds.bottom - 26) {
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
          label: '帮我勾选示例文件', onclick: () => { v.selected = exampleSelection(); v.filter = 'all'; render() },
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
    main.append(coach(`${step.title}（${idx + 1}/${steps.length}）`, step.text, actions))
  }

  const demoLabel = '新手引导 · 模拟操作'

  function renderBanner() {
    const banner = el('div', 'vt-banner')
    banner.append(el('strong', '', demoLabel),
      el('span', '', '仅使用示例文件，不会读取或移动你的文件，也不会更改实际设置。'),
      button('退出引导', 'btn btn-sm', finish, 'vt-exit'))
    return banner
  }

  function renderHeader() {
    const header = el('header', 'app-header vt-header')
    const brand = document.querySelector('.app .brand').cloneNode(true)
    const nav = $('nav').cloneNode(true)
    nav.id = 'vt-nav'
    for (const tab of nav.querySelectorAll('button')) {
      const id = tab.dataset.page
      const active = page === id || (page === 'collisions' && id === 'organize')
      tab.id = 'vt-nav-' + id
      tab.classList.toggle('is-active', active)
      tab.removeAttribute('aria-current')
      if (active) tab.setAttribute('aria-current', 'page')
      tab.onclick = () => { page = id; render() }
    }
    const controls = el('div', 'row vt-controls')
    controls.append(el('span', 'vt-progress', progressLabel()))
    header.append(brand, nav, controls)
    return header
  }

  function totalTargets(rows) {
    return [...new Set(rows.map((row) => row.toDir))]
  }

  function confirmedRows() { return v.rows.filter((row) => row.status === 'confirmed') }

  function resetOrganize() {
    stopTimers()
    const { theme, rules, batches, provider, modelName, modelBaseUrl, template, rename } = v
    v = { ...freshState(), theme, rules, batches, provider, modelName, modelBaseUrl, template, rename }
    page = 'organize'
    lastRenderKey = ''
    render()
  }

  function exampleSelection() {
    return new Set(v.rows.filter(row => row.status === 'pending').slice(0, 2).map(row => row.id))
  }

  function startScan() {
    stopTimers()
    const exclusions = [...v.exclusions, ...v.rules]
    v.rows = sampleRows().filter(row => v.types.has(row.type || 'document') && !exclusions.some(entry => {
      const [type, ...parts] = entry.split('：')
      const value = parts.join('：').toLowerCase()
      if (type === '目录') return row.fromDir === value
      if (type === '后缀') return row.name.toLowerCase().endsWith('.' + value.replace(/^\./, ''))
      return row.name.toLowerCase().includes(value)
    }))
    if (!v.rows.length) {
      $('vt-status').textContent = '没有匹配的示例文件，请调整文件类型或排除项。'
      return
    }
    v.selected = exampleSelection()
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
    if (text) text.textContent = (v.scanPaused ? '已暂停：' : '分析中：') + v.scanPercent + '% · 匹配 ' + Math.floor(v.rows.length * v.scanPercent / 100) + ' · 跳过 0 · 失败 0'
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
    const card = templates.auth.cloneNode(true)
    const get = id => card.querySelector('#vt-' + id)
    const pick = get('pick-dir')
    pick.classList.toggle('btn-primary', !v.picked)
    pick.querySelector('span').textContent = v.picked ? '更换示例文件夹' : '选择示例文件夹'
    pick.onclick = () => {
      v.modal = { kind: 'picker', selected: v.pickedPath }
      render()
    }
    const zone = get('folder-zone')
    card.querySelector('.home-heading h2').textContent = '整理演练'
    zone.querySelector('h3').textContent = '用示例文件练习整理'
    zone.querySelector('p').textContent = '从选择文件夹到撤销移动，跟着提示走一遍完整流程。'
    zone.querySelector('small').textContent = '想整理自己的文件？请先退出引导。'
    zone.ondragover = event => event.preventDefault()
    zone.ondrop = event => { event.preventDefault(); pick.click() }
    if (v.picked) {
      zone.querySelector('h3').textContent = '已选 1 个示例文件夹'
      const chip = el('li', 'chip')
      const remove = button('×', '', () => { v.picked = false; render() }, 'vt-remove-dir')
      remove.setAttribute('aria-label', '移除示例文件夹')
      chip.append(el('span', '', v.pickedPath), remove)
      get('dir-list').append(chip)
    }
    const scan = get('scan')
    scan.firstChild.textContent = '模拟扫描'
    scan.onclick = startScan
    scan.disabled = !v.picked || !v.types.size
    const types = get('scan-options')
    types.open = v.advanced
    types.ontoggle = () => { if (types.isConnected) v.advanced = types.open }
    const checks = [...types.querySelectorAll('input')]
    function refreshTypes() {
      get('type-summary').textContent = checks.filter(input => input.checked)
        .map(input => input.parentElement.textContent.trim()).join('、') || '请至少选择一种'
      scan.disabled = !v.picked || !v.types.size
    }
    for (const input of checks) {
      input.checked = v.types.has(input.value)
      input.onchange = () => {
        if (input.checked) v.types.add(input.value)
        else v.types.delete(input.value)
        refreshTypes()
      }
    }
    refreshTypes()
    const exclude = get('one-off')
    exclude.open = v.excludeOpen
    exclude.ontoggle = () => { if (exclude.isConnected) v.excludeOpen = exclude.open }
    function updateExclusions() {
      get('exclude-summary').textContent = v.exclusions.length ? v.exclusions.length + ' 项' : '未添加'
      const list = get('exclude-lists')
      list.replaceChildren()
      for (const value of v.exclusions) {
        const pill = el('span', 'pill', value)
        pill.append(button('×', '', () => {
          v.exclusions = v.exclusions.filter(item => item !== value)
          updateExclusions()
        }))
        list.append(pill)
      }
    }
    function add(value) {
      if (!v.exclusions.includes(value)) v.exclusions.push(value)
      updateExclusions()
    }
    get('pick-exclude-dir').disabled = !v.picked
    get('pick-exclude-dir').onclick = () => add('目录：旧资料')
    for (const key of ['keyword','ext']) {
      const input = get('exclude-' + key)
      const submit = get('add-' + key)
      submit.onclick = () => {
        if (!input.value.trim()) return input.focus()
        add((key === 'ext' ? '后缀：' : '关键词：') + input.value.trim())
        input.value = ''
      }
      input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) submit.click() }
    }
    updateExclusions()
    main.append(card)
    main.append(v.picked
      ? coach('第 1 步 · 检查扫描范围', '展开「文件类型」或「本次排除」调整示例范围。点击「模拟扫描」生成建议，预览时仍可调整。')
      : coach('第 1 步 · 选择范围与隐私', '点击「选择示例文件夹」试一试。实际整理时，你也可以拖入一个文件夹，再通过系统窗口确认。', [
        { label: '直接使用示例目录', primary: true, onclick: () => { v.picked = true; render() }, id: 'vt-pick-example' },
        { label: '了解设置', onclick: () => { page = 'settings'; render() }, id: 'vt-auth-settings' },
      ]))
  }

  function renderScanning(main) {
    const card = el('div', 'vt-card')
    const head = el('div', 'vt-card-head')
    head.append(el('h2', undefined, '分析文件'))
    card.append(head)
    const text = el('p', undefined, '分析中：0% · 匹配 0 · 跳过 0 · 失败 0')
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
    main.append(coach('第 2 步 · 等待扫描完成', '进度条会显示枚举、解析与分类进度。可以点「暂停」「继续」或「取消扫描」。\n扫描只生成分类建议，不会移动或修改任何文件。', [
      { label: '跳过等待，直接看预览', onclick: skipScan, id: 'vt-skip-scan' },
    ]))
    updateScanDom()
  }

  const needsReview = row => row.tier === '需复核' && row.status === 'pending'

  function visibleRows() {
    const query = v.query.trim().toLowerCase()
    return v.rows.filter((row) => {
      if (v.category !== 'all' && row.category !== v.category) return false
      if (v.filter !== 'all') {
        if (v.filter === 'reviewed' ? !needsReview(row) : row.status !== v.filter) return false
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
    h2.append(el('span', 'step-chip', '第 3 步'), document.createTextNode(' 整理预览'))
    head.append(h2, el('span', 'hint', `共 ${v.rows.length} 条 · 已确认 ${confirmed.length} · 已排除 ${excluded}`),
      button('重新选目录', 'btn', resetOrganize, 'vt-restart'))
    card.append(head)
    const searchRow = el('div', 'row')
    const search = document.createElement('input')
    search.type = 'text'
    search.setAttribute('aria-label', '搜索示例文件')
    search.placeholder = '在「本次整理」中搜索'
    search.value = v.query
    search.id = 'vt-search'
    search.onchange = () => { v.query = search.value; render() }
    searchRow.append(search, el('span', 'hint', '可以按文件名、路径或分类搜索'))
    card.append(searchRow)
    const filterRow = el('div', 'vt-toolbar')
    filterRow.id = 'vt-filter-row'
    filterRow.append(el('strong', undefined, '筛选'))
    for (const [key, label] of [['all', '全部'], ['pending', '待确认'], ['confirmed', '已确认'], ['conflict', '冲突'], ['reviewed', '需复核']]) {
      const count = key === 'all' ? v.rows.length : key === 'reviewed' ? v.rows.filter(needsReview).length : v.rows.filter((row) => row.status === key).length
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
    runRow.append(execute)
    if (!v.result) runRow.append(button('删除本次整理', 'btn btn-sm btn-danger', () => setNotice('只删除本次整理的扫描建议与记录，不会删除任何用户文件。'), 'vt-delete'))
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
    v.result = { items: rows.map((row) => ({ ...row, result: 'success' })), root: v.pickedPath }
    v.batches.push(v.result)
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
    h2.append(el('span', 'step-chip', '第 4 步'), document.createTextNode(' 执行结果'))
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
        v.category = 'all'
        v.query = ''
        v.selected = exampleSelection()
        v.guideStep.preview = 0
        v.notice = '已回到整理预览，可以继续核对剩余文件。'
        render()
      }, 'vt-continue'),
      button('开始下一轮整理', 'btn', resetOrganize, 'vt-new-round'),
    )
    card.append(buttons)
    if (v.notice) card.append(el('div', 'vt-message', v.notice))
    renderBatch(card, v.result)
    main.append(card)
    main.append(coach('第 4 步 · 执行结果', '点击目录查看这一批的文件。可继续整理剩余文件，也可以演练撤销。退出演示后，所有示例操作都会清空。', [
      { label: '完成引导', primary: true, onclick: finish, id: 'vt-done' },
      { label: '再演示一次', onclick: resetOrganize, id: 'vt-again' },
      { label: '看看记录页', onclick: () => { page = 'records'; render() }, id: 'vt-go-records' },
    ]))
  }

  function openCollisions() {
    if (!v.rows.some(row => row.status === 'conflict')) return applyCollision()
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
      conflict.originalName = conflict.name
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
    box.append(el('strong', 'vt-modal-label', demoLabel))
    if (modal.kind === 'undo') {
      const { batch, safe } = modal
      box.append(el('h3', '', '模拟撤销当前批次？'),
        el('p', '', (safe ? '仅还原可恢复项。' : '') + '本批有 ' + batch.items.length + ' 个示例文件。内容已修改或被占用的文件不会被覆盖。'))
      const actions = el('div', 'vt-modal-actions')
      actions.append(button('取消', 'btn', () => { v.modal = null; render() }),
        button('模拟撤销', 'btn btn-danger', () => {
          batch.revert = { items: batch.items.map(row => row.id === batch.changedId
            ? { executionItemId: row.id, result: 'notRecoverable', reason: '移动后文件内容已修改，无法安全还原。' }
            : { executionItemId: row.id, result: 'reverted' }) }
          v.modal = null
          render()
        }, 'vt-confirm-revert'))
      box.append(actions)
    } else if (modal.kind === 'picker') {
      box.append(el('h3', undefined, '选择示例文件夹'))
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
        button('使用示例文件夹', 'btn btn-primary', () => {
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
      box.append(el('h3', undefined, '模拟移动示例文件？'))
      box.append(el('p', undefined, `将移动 ${modal.count} 个文件到 ${modal.targets.length} 个目标目录：`))
      for (const target of modal.targets) box.append(el('p', 'hint', v.pickedPath + '\\' + target.replaceAll(' › ', '\\')))
      box.append(el('p', 'hint', '这里只演示移动。实际整理时，请先核对目标目录，再确认执行。'))
      const actions = el('div', 'vt-modal-actions')
      actions.append(
        button('取消', 'btn', () => { v.modal = null; render() }),
        button('模拟移动', 'btn btn-primary', doExecute, 'vt-confirm-exec'),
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
    const panel = templates.settings.cloneNode(true)
    panel.className = 'vt-panel'
    const get = id => panel.querySelector('#vt-' + id)
    get('guide-replay').remove()
    const theme = get('theme-choice')
    theme.value = v.theme
    theme.onchange = () => {
      v.theme = theme.value
      host.dataset.theme = v.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : v.theme
    }
    const provider = get('set-modelProvider')
    provider.id = 'vt-model-source'
    provider.value = v.provider
    provider.onchange = () => { v.provider = provider.value }
    for (const key of ['modelName', 'modelBaseUrl']) {
      const field = get('set-' + key)
      field.value = v[key]
      field.oninput = () => { v[key] = field.value }
    }
    const save = get('save-model-config')
    save.parentElement.id = 'vt-model-actions'
    const feedback = text => { v.settingsNotice = text; render() }
    save.onclick = () => feedback('示例配置已保存，实际设置未改变。')
    get('discover-model').id = 'vt-detect-model'
    get('detect-model').onclick = () => {
      v.provider = 'local'
      v.modelBaseUrl = 'http://127.0.0.1:11434/v1'
      v.modelName = 'qwen2.5:7b'
      if (v.guideStep.settings === 1) v.guideStep.settings = 2
      feedback('演示已切换至示例模型，没有检测或更改本机服务。')
    }
    get('test-model').onclick = () => feedback('示例连接正常。实际测试时会检查本机服务。')
    get('preview-model').onclick = () => feedback('发送预览包含文件名、相对路径、类型和有限正文片段。')
    get('model-status').textContent = v.settingsNotice
    get('health').textContent = '正常（示例）'
    get('refresh').onclick = () => feedback('实际使用时可重新检测本机服务状态。')
    get('clear-application-data').disabled = true
    get('clear-application-status').textContent = '演示中不可清除数据。'
    const example = { db: { ok: true }, model: { mode: v.provider, status: 'ready' }, version: '示例版本' }
    renderHealth(example, get('health-overview'))
    get('log').textContent = JSON.stringify(example, null, 2)
    main.append(panel)
    renderStepCoach(main, 'settings')
  }

  function renderRules(main) {
    const panel = templates.rules.cloneNode(true)
    panel.className = 'vt-panel'
    const get = id => panel.querySelector('#vt-' + id)
    const name = get('set-renameTemplate')
    name.id = 'vt-rule-template'
    name.value = v.template
    name.oninput = () => { v.template = name.value }
    const toggle = get('set-suggestNamesFromContent')
    toggle.checked = v.rename
    toggle.onchange = () => { v.rename = toggle.checked }
    get('save-rules').onclick = () => { get('rules-status').textContent = '示例规则已保存' }
    get('rules-status').textContent = ''
    const type = get('exclusion-rule-type')
    type.parentElement.id = 'vt-rule-exclusions'
    type.value = v.ruleType
    type.onchange = () => { v.ruleType = type.value; render() }
    const field = get('exclusion-rule-value')
    const list = get('exclusion-rule-list')
    list.replaceChildren()
    if (!v.rules.length) list.append(emptyGuide('privacy-symbol', '尚未设置长期排除项', '选择目录，或输入关键词、后缀后按回车。'))
    for (const value of v.rules) {
      const row = el('div', 'chip', value)
      row.append(button('移除', 'btn btn-sm', () => { v.rules = v.rules.filter(item => item !== value); render() }))
      list.append(row)
    }
    function add(value) {
      if (!v.rules.includes(value)) v.rules.push(value)
      render()
    }
    get('pick-rule-dir').onclick = () => add('目录：旧资料')
    field.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && field.value.trim() && type.value !== 'dir') {
        add(type.selectedOptions[0].text + '：' + field.value.trim())
      }
    }
    get('exclusion-status').textContent = v.rules.length ? '示例排除项已自动保存' : ''
    main.append(panel)
    renderStepCoach(main, 'rules')
  }

  function renderBatch(card, batch, history = false) {
    const actions = el('div', 'row')
    const note = el('p', 'hint')
    note.setAttribute('role', 'status')
    const undo = safe => {
      v.modal = { kind: 'undo', batch, safe }
      render()
    }
    const label = history ? '撤销这批' : '撤销本次执行'
    if (!batch.revert) {
      actions.append(button(label, 'btn btn-danger', () => undo(false), history ? undefined : 'vt-revert'))
      if (!history) actions.append(button('仅撤销本批可恢复项', 'btn', () => undo(true), 'vt-revert-safe'))
    }
    card.append(actions, note)
    const items = batch.items.map(row => ({
      id: row.id, result: 'success',
      fromPath: [batch.root, row.fromDir, row.originalName || row.name].join('/'),
      toPath: [batch.root, ...row.toDir.split(' › '), row.name].join('/'),
    }))
    renderRecordTree(card, { items, revert: batch.revert }, [batch.root], 'all', path => {
      note.textContent = '示例位置  ' + path
    })
    if (batch.revert) {
      const count = batch.revert.items.filter(item => item.result === 'reverted').length
      note.textContent = '已撤销 ' + count + ' 项（示例）' + (count < items.length ? '，请核对不可恢复项' : '')
      const report = el('div')
      renderRevertItems(report, batch.revert, items)
      card.append(report)
    }
  }

  function renderRecords(main) {
    const card = el('div', 'vt-card')
    card.append(el('h2', '', '整理记录'))
    const batches = v.batches.length ? v.batches : [v.historyExample]
    for (const [index, batch] of batches.entries()) {
      card.append(el('h3', '', '变更清单 · ' + batch.root + ' · 第 ' + (index + 1) + ' 批'))
      renderBatch(card, batch, true)
    }
    main.append(card)
    main.append(coach('记录页 · 回看整理与撤销', '按目录核对移动前后的位置。只要执行过一批，任务记录就会保留。撤销前会检查文件，改名、内容变更或占用等问题会在撤销结果中说明。', [
      { label: '回到整理模拟', primary: true, onclick: () => { page = 'organize'; render() }, id: 'vt-back-organize' },
    ]))
  }

  function renderSearch(main) {
    const panel = templates.search.cloneNode(true)
    const get = id => panel.querySelector('#vt-' + id)
    const input = get('search-input')
    const result = get('search-result')
    let files = sampleRows()
    const reset = () => {
      input.value = ''
      files = sampleRows()
      result.replaceChildren()
      panel.querySelector('.search-welcome').hidden = false
    }
    get('new-search').onclick = reset
    for (const scope of panel.querySelectorAll('input[type=radio]')) {
      scope.onchange = () => {
        reset()
        get('scope-note').textContent = scope.value === 'index' ? '仅使用示例索引，实际使用需先建立索引。' : ''
      }
    }
    get('search-btn').onclick = () => {
      const query = input.value.trim().toLowerCase()
      if (!query) return
      panel.querySelector('.search-welcome').hidden = true
      const token = query.replace(/^只看\s*/, '')
      files = (query.startsWith('只看') ? files : sampleRows()).filter(row =>
        [row.name, row.toDir, row.reason].join(' ').toLowerCase().includes(token))
      result.replaceChildren(el('p', '', input.value))
      for (const row of files) result.append(el('p', '', row.name + ' · ' + row.toDir))
      if (!files.length) result.append(el('p', 'hint', '示例中没有匹配项，试试「实验」。'))
      input.value = ''
    }
    input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) get('search-btn').click() }
    main.append(panel)
    main.append(coach('查找文件 · 按内容或类型筛选', '输入「实验」，再追问「只看 PDF」。演示仅匹配示例关键词，不会检索本机文件。', [
      { label: '回到整理模拟', primary: true, onclick: () => { page = 'organize'; render() }, id: 'vt-back-organize' },
    ]))
  }

  function render() {
    if (!open) return
    const previousScroll = host.querySelector('.vt-main')?.scrollTop ?? 0
    const key = page + ':' + (page === 'organize' ? v.stage : '')
    host.replaceChildren(renderBanner(), renderHeader())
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
    if (page === 'organize' && v.stage === 'scanning') updateScanDom()
    const panel = main.querySelector('.vt-coach')
    if (panel) host.append(panel)
    const modal = renderModal()
    if (modal) {
      for (const child of host.children) child.inert = true
      host.append(modal)
      modal.querySelector('button')?.focus()
    }
    main.scrollTop = key === lastRenderKey ? previousScroll : 0
    lastRenderKey = key
    applyFocus()
  }

  host.addEventListener('scroll', () => { if (open) positionPointer() }, { passive: true, capture: true })
  window.addEventListener('resize', () => { if (open) positionPointer() })
  window.addEventListener('keydown', event => {
    if (!open || event.key !== 'Escape') return
    event.stopImmediatePropagation()
    event.preventDefault()
    if (v.modal || v.drawer) {
      v.modal = null
      v.drawer = null
      render()
    } else finish()
  }, true)
  $('guide-replay').onclick = openTour
  let seen = false
  try { seen = localStorage.getItem(KEY) === '1' } catch { /* 使用首次启动流程 */ }
  if (!seen) openTour()
}
setupGuide()
