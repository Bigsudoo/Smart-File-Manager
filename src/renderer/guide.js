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
      title: '📁 第 3 站 · 整理第 1 步：点击「选择目录…」',
      text: '🧭 整理全流程：📁 选择目录 → 🔍 扫描分析 → 👀 核对预览 → ✅ 确认并执行 → 📋 记录与撤销\n点「选择目录…」，在弹出的系统窗口里选中要整理的文件夹（可以一次选多个目录）。扫描和预览阶段都不会改动原文件。',
      mock: 'dialog',
    },
    {
      page: 'organize', id: 'auth-card', control: '选择后的整理页',
      title: '📂 第 4 步：选好目录后的页面',
      text: '选好目录后回到这里：\n• 顶部显示已选择的目录，点右侧 ✕ 可以移除。\n• 「▸ 高级选项」里可选择文档 / 压缩包 / 图片 / 视频。\n• 「本次排除项」可以点「添加排除目录…」（逐层展开目录树勾选）、输入关键词或后缀排除。\n• 确认无误后点「开始扫描」。',
      mock: 'auth',
    },
    {
      page: 'organize', id: 'scan', control: '开始扫描',
      title: '🔍 第 5 步：点击「开始扫描」并等待',
      text: '点击「开始扫描」后进入「STEP 2 分析文件」：\n• 进度条显示枚举、解析与分类进度；可以点「暂停」「继续」或「取消扫描」。\n• 扫描只生成分类建议，不会移动或修改任何文件。\n• 等待扫描完成即可进入整理预览。',
      mock: 'scan',
    },
    {
      page: 'organize', id: 'preview-card', control: '整理预览 · 工具栏',
      title: '👀 第 6 步：STEP 3 整理预览 · 工具栏按钮',
      text: '扫描完成后进入这个界面，顶部和工具栏的按钮分别是：\n• 重新选目录：保留记录，回到第 1 步重新选择。\n• 搜索框（在「本次整理」中搜索）：按文件名、路径或正文查找。\n• 左侧「文件分类」：点「全部文件」或分类目录筛选列表。\n• 筛选：待确认 / 已确认 / 冲突 / 已复核，点击只看对应状态。\n• 全部折叠 / 全部展开：控制分组列表。\n• ☑ / ☐：全选或取消勾选当前列表；确认所选：列入待执行；取消确认：撤回确认；排除所选：不移动；批量改目录…：统一改目标目录。\n• 同名检查：处理同名冲突（可对比预览、保留两份或留在原地）。\n• 执行已确认文件（N 个文件）：移动已确认项；删除本次整理：只删记录、不删文件。',
      mock: 'preview',
    },
    {
      page: 'organize', id: 'preview-card', control: '文件行与依据',
      title: '📄 第 7 步：核对每一行，查看「改目标…」和「依据」',
      text: '每一行显示置信度、文件名、原目录 → 目标目录、状态和操作：\n• 勾选框：选择要确认或排除的文件；状态标签会显示待确认 / 已确认 / 同名冲突。\n• 改目标…：打开后可以修改这条的目标目录，或从全部目录里选择。\n• 依据：打开侧边抽屉，查看分类理由；抽屉里还能打开文件、修改文件名、改目标或排除此文件。\n• 点击整行同样打开「依据」抽屉。',
      mock: 'preview',
    },
    {
      page: 'organize', id: 'preview-card', control: '确认执行与结果',
      title: '✅ 第 8 步：确认执行 → STEP 4 执行结果',
      text: '确认好文件后点「执行已确认文件」：\n• 确认弹窗会列出全部目标目录，点「确认执行」才会真正移动文件；被修改或被占用的项标为不可恢复，绝不覆盖。\n• 执行完成后进入「STEP 4 执行结果」，可继续整理剩余文件或开始下一轮。\n• 需要还原时点「撤销所选批次」或「仅撤销本批可恢复项」；撤销后空出来的分类目录会自动清理。',
      mock: 'result',
    },
    {
      page: 'records', id: 'record-tabs', control: '任务状态筛选',
      title: '📋 记录页 · 回看整理与撤销',
      text: '「记录」里按状态筛选历史任务：\n• 点「查看变更清单」核对每个文件的原路径 → 目标路径和结果。\n• 需要还原时点击「撤销这批」；被修改或被占用的文件会标为不可恢复，绝不覆盖。',
    },
    {
      page: 'search', id: 'search-input', control: '搜索框',
      title: '🔍 查找页 · 支持继续追问',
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

  function mockButton(text, variant = '') {
    return el('span', 'guide-mock-btn' + (variant ? ' ' + variant : ''), text)
  }
  function mockRow(...children) {
    const row = el('div', 'guide-mock-row')
    row.append(...children.filter(Boolean))
    return row
  }
  function mockInput(text) {
    return el('span', 'guide-mock-input', text)
  }
  function mockFile(name, route, status, conflicted = false) {
    const row = el('div', 'guide-mock-file')
    const actions = el('span', 'guide-mock-actions')
    actions.append(mockButton('改目标…', 'primary small'), mockButton('依据', 'small'))
    row.append(el('span', undefined, name), el('span', undefined, route),
      el('span', 'guide-mock-tag' + (conflicted ? ' danger' : ''), status), actions)
    return row
  }
  function renderMock(kind) {
    const box = el('div', 'guide-mock')
    if (kind === 'dialog') {
      box.append(
        el('div', 'guide-mock-title', '📂 选择要整理的目录'),
        mockRow(el('span', 'guide-mock-label', '文件夹：'), mockInput('D:\\Blender')),
        mockRow(mockButton('选择文件夹', 'primary'), mockButton('取消')),
        el('div', 'guide-hint', '系统窗口可单选或多选目录，不接受手输路径。'),
      )
    } else if (kind === 'auth') {
      box.append(
        el('div', 'guide-mock-title', '📁 STEP 1 · 选择范围与隐私'),
        mockRow(el('span', 'guide-mock-chip active', '已选择 1 个整理目录')),
        mockRow(mockInput('D:\\Blender')),
        mockRow(mockButton('▸ 高级选项（文件类型）')),
        mockRow(el('span', 'guide-mock-label', '本次排除项：'), mockButton('添加排除目录…'),
          mockInput('关键词，例如：草稿'), mockButton('添加关键词'), mockInput('后缀，例如：.tmp'), mockButton('添加后缀')),
        mockRow(mockButton('开始扫描', 'primary')),
      )
    } else if (kind === 'scan') {
      const progress = el('div', 'guide-mock-progress')
      progress.append(el('span'))
      box.append(
        el('div', 'guide-mock-title', '🔍 STEP 2 · 分析文件'),
        el('div', undefined, '扫描中（enumerating）：111/? · 匹配 0 · 跳过 0 · 失败 0'),
        progress,
        mockRow(mockButton('暂停'), mockButton('继续'), mockButton('取消扫描', 'danger')),
        el('div', 'guide-hint', '等待完成；扫描过程只读，不改动原文件。'),
      )
    } else if (kind === 'preview') {
      const table = el('div', 'guide-mock-table')
      table.append(
        mockFile('fallbackBlackDomeLight.png', '根目录 → 其他资料 › 图片', '待确认'),
        mockFile('license.txt', '根目录 → 未归类', '同名冲突', true),
        mockFile('readme.txt', '根目录 → 未归类', '待确认'),
      )
      const previewTitle = el('div', 'guide-mock-title', '👀 STEP 3 · 整理预览　共 112 条 · 已确认 0 · 已排除 0')
      previewTitle.append(mockButton('重新选目录', 'small'))
      box.append(
        previewTitle,
        mockRow(el('span', 'guide-mock-label', '筛选：'), el('span', 'guide-mock-chip active', '待确认 80'),
          el('span', 'guide-mock-chip', '已确认 0'), el('span', 'guide-mock-chip', '冲突 32'), el('span', 'guide-mock-chip', '已复核 0')),
        mockRow(el('span', 'guide-mock-label', '选择：'), mockButton('☑ 全选'), mockButton('☐ 取消勾选'),
          mockButton('确认所选', 'primary'), mockButton('取消确认'), mockButton('排除所选'), mockButton('批量改目录…')),
        mockRow(el('span', 'guide-mock-label', '检查：'), mockButton('同名检查 · 目标冲突 32 项', 'danger')),
        mockRow(el('span', 'guide-mock-label', '整理：'), mockButton('执行已确认文件（0 个文件）', 'primary'),
          mockButton('删除本次整理', 'danger')),
        table,
      )
    } else if (kind === 'result') {
      box.append(
        el('div', 'guide-mock-title', '✅ 确认执行 → STEP 4 · 执行结果'),
        el('div', undefined, '将移动 5 个文件到 3 个目标目录：'),
        el('div', 'guide-mock-input', 'D:\\示例\\规章制度 ↵ D:\\示例\\教学相关 ↵ D:\\示例\\财务与税务'),
        mockRow(mockButton('取消'), mockButton('确认执行', 'primary')),
        mockRow(el('span', 'guide-mock-chip', '成功 5'), el('span', 'guide-mock-chip', '失败 0'),
          mockButton('继续整理（剩余 3 份）', 'primary'), mockButton('开始下一轮整理')),
        mockRow(el('span', 'guide-mock-label', '撤销：'), mockButton('撤销所选批次', 'danger'),
          mockButton('仅撤销本批可恢复项')),
      )
    }
    return box
  }
  function renderDemo(step) {
    const host = $('guide-demo')
    host.replaceChildren()
    host.hidden = !step.mock && !step.flow && !step.sample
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
    if (step.mock) host.append(renderMock(step.mock))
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
