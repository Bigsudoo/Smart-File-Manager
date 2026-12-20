// 用 Electron 隐藏窗口验证真实 DOM。仅模拟 IPC，不访问用户文件或模型。
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
app.setPath('userData', path.resolve('.userdata-navigation'))
app.disableHardwareAcceleration()

async function exercise() {
  function check(value, message) {
    if (!value) throw new Error(message)
  }
  if (!$('virtual-tour').hidden) $('vt-exit').click()
  const calls = []
  const file = { name: '演出安排.pdf', path: 'D:/示例/演出安排.pdf', fileId: 'one', actions: ['revealInFolder'] }
  window.folio = { invoke: async (action, body) => {
    calls.push({ action, body })
    if (action === 'GET /v1/settings' || action === 'PATCH /v1/settings') {
      return { status: 200, body: { conflictPolicy: 'ask', undoWindowHours: 24,
        renameTemplate: '{name}_{n}{ext}', logRetentionDays: 30, exclusionRules: [] } }
    }
    return { status: 200, body: { items: action === 'POST /v1/search' ? [file] : [], revealed: true } }
  } }
  showPage('rules')
  await loadRules()
  check(!document.querySelector('#bulk-auto-rename,#reload-rules') && $('set-suggestNamesFromContent'), '规则页操作不正确')
  check(!$('topbar') && !$('set-maxBatch') && !$('set-undoWindowHours') && !$('set-logRetentionDays') &&
    !$('add-exclusion-rule') && !$('save-exclusion-rules'), '应删除的页眉或规则控件仍在')
  await document.querySelector('.brand-mark').decode()
  check(!$('scan-options').open && selectedTypes().join() === 'document,archive,image,video', '高级选项初始状态错误')
  check($('exclusion-rule-list').querySelector('.empty-guide'), '长期排除缺少引导')
  state.records = []
  renderRecords()
  check($('record-list').querySelector('.empty-guide button'), '空记录缺少操作入口')
  await document.querySelector('.folder-art').decode()
  state.dirs = ['D:/示例']
  renderDirs()
  check(!$('pick-dir').classList.contains('btn-primary'), '选择目录后应突出扫描')
  const types = [...$('type-row').querySelectorAll('input')]
  types.forEach(input => input.click())
  check($('scan').disabled, '全不选时仍可扫描')
  types.forEach(input => input.click())
  check(!$('scan').disabled, '恢复类型后无法扫描')
  state.dirs = []
  updateScanButton()
  check(!document.getElementById('set-conflictPolicy'), '规则页仍显示默认重名策略')
  check(state.conflictPolicy === 'ask', '未保留现有的冲突策略')
  await saveRules()
  const settingsPatch = calls.find(call => call.action === 'PATCH /v1/settings')
  check(!Object.hasOwn(settingsPatch.body, 'maxBatch') && !Object.hasOwn(settingsPatch.body, 'undoWindowHours') &&
    !Object.hasOwn(settingsPatch.body, 'logRetentionDays'), '保存规则仍提交已删除字段')
  check(!Object.hasOwn(settingsPatch.body, 'conflictPolicy'), '保存其他规则时覆盖了现有策略')
  check($('rules-status').textContent === '已保存', '规则保存提示仍带多余信息')
  const rulesInvoke = window.folio.invoke
  const rulePatches = []
  window.folio.invoke = async (action, body) => {
    if (action === 'POST /v1/system/pick-directory') return { status: 200, body: { canceled: false, path: 'D:/示例/草稿' } }
    if (action === 'PATCH /v1/settings') {
      rulePatches.push(body)
      return { status: 200, body: { conflictPolicy: 'ask', undoWindowHours: 24,
        renameTemplate: '{name}_{n}{ext}', logRetentionDays: 30, exclusionRules: body.exclusionRules } }
    }
    return { status: 200, body: {} }
  }
  await pickRuleDirectory()
  check(rulePatches.at(-1)?.exclusionRules?.length === 1 && rulePatches.at(-1).exclusionRules[0].value === 'D:/示例/草稿',
    '选择长期排除目录未自动添加保存')
  $('exclusion-rule-type').value = 'keyword'
  $('exclusion-rule-value').value = '机密'
  await addExclusionRule()
  check(rulePatches.at(-1)?.exclusionRules?.length === 2 && state.exclusionRules[1].type === 'keyword',
    '长期排除项添加未自动保存')
  window.folio.invoke = rulesInvoke
  showPage('search')
  $('search-input').value = '帮我找演出安排'
  await runSearch()
  $('search-input').value = '只看 PDF'
  await runSearch()
  check(calls.at(-1).body.strategy === 'localModel', '未请求本机模型')
  check(calls.at(-1).body.history[0] === '帮我找演出安排', '追问丢失主题')
  check($('search-result').textContent.includes(file.path), '未展示文件地址')
  $('search-result').querySelector('button').click()
  check(calls.at(-1).action === 'POST /v1/search/reveal' && calls.at(-1).body.fileId === 'one', '定位参数错误')
  document.querySelector('input[name="search-scope"][value="index"]').click()
  check(!$('search-result').children.length && !searchHistory.length, '跨范围残留对话')
  $('search-input').value = '找课件'
  await runSearch()
  $('new-search').click()
  check(!$('search-result').children.length && !searchHistory.length, '新对话残留历史')
  showPage('organize')
  const originalInvoke = window.folio.invoke
  check(!$('pick-exclude-dirs') && !$('set-modelKeyInput') && !$('model-key-state'), '旧入口仍在')
  check(!$('set-incrementalNotify') && !$('save-settings') && !$('reload-settings') && !$('settings-status'),
    '设置页已删除的通知控件仍在')
  const beforeDiscover = window.folio.invoke
  const modelPatches = []
  window.folio.invoke = async (action, body) => {
    if (action === 'POST /v1/model/discover') {
      return { status: 200, body: { candidates: [{ baseUrl: 'http://127.0.0.1:11434/v1', reachable: true,
        models: ['qwen2.5:7b'], latencyMs: 10, error: null }], note: '' } }
    }
    if (action === 'PATCH /v1/model/config') {
      modelPatches.push(body)
      return { status: 200, body: { mode: 'local', baseUrl: body.baseUrl, model: body.model, hasKey: false } }
    }
    if (action === 'GET /v1/model/config') {
      return { status: 200, body: { mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b', hasKey: false } }
    }
    return { status: 200, body: {} }
  }
  await discoverModel()
  check(modelPatches.length === 1 && modelPatches[0].mode === 'local' && modelPatches[0].model === 'qwen2.5:7b',
    '检测到本机模型后未自动保存')
  window.folio.invoke = beforeDiscover
  $('set-modelProvider').value = 'local'
  await saveModelConfig()
  check($('model-status').textContent === '已保存：本地模型', '保存模型后应只提示当前模式')
  check(!/(?:BR|FR)-[0-9]+|云端模型|API Key/.test(document.body.textContent), '页面含内部编号或云端配置')
  let picks = 0
  window.folio.invoke = async (action, body) => {
    if (action === 'POST /v1/system/list-directories') {
      check(body?.path === 'D:/示例/A', '目录树展开请求路径错误')
      return { status: 200, body: { path: body.path, children: ['D:/示例/A/一', 'D:/示例/A/二'] } }
    }
    check(action === 'POST /v1/system/pick-directory' && body.listChildren && body.multi, '未请求子目录')
    picks++
    return { status: 200, body: picks === 1 ? {
      canceled: false, paths: ['D:/示例'], children: ['D:/示例/A', 'D:/示例/B', 'D:/示例/C', 'D:/示例/D'],
    } : {
      canceled: false, paths: ['D:/abc', 'D:/bcd'], children: ['D:/abc/A', 'D:/bcd/A'],
    } }
  }
  await addDirectory()
  $('pick-exclude-dir').click()
  check($('batch-exclusions').open && !$('batch-options').querySelector('.exclude-root') && picks === 1, '单目录应直接勾选')
  const options = $('batch-options').querySelectorAll('input')
  for (const i of [0, 2, 3]) options[i].click()
  $('batch-apply').click()
  check(state.exclusions.dirs.length === 3 && $('status').textContent.includes('已添加 3'), '批量排除计数错误')
  $('pick-exclude-dir').click()
  check($('batch-options').querySelector('input').disabled, '重复排除未标记')
  $('batch-all').click()
  $('batch-apply').click()
  check($('status').textContent.includes('新增 1') && $('status').textContent.includes('已添加 4'), '累计排除数量错误')
  $('pick-exclude-dir').click()
  $('batch-options').querySelector('.exclude-toggle').click()
  await new Promise(resolve => setTimeout(resolve, 0))
  check($('batch-options').textContent.includes('一') && $('batch-options').textContent.includes('二'),
    '排除目录未按层展开子目录')
  $('batch-exclusions').close()
  newRound()
  await addDirectory()
  $('pick-exclude-dir').click()
  const heads = $('batch-options').querySelectorAll('.exclude-root')
  check(heads.length === 2 && heads[0].nextElementSibling.hidden, '多目录未分组')
  heads[0].querySelector('span').dispatchEvent(new MouseEvent('dblclick'))
  heads[0].nextElementSibling.querySelector('input').click()
  check(!heads[0].nextElementSibling.hidden, '双击未展开')
  heads[0].querySelector('button').click()
  heads[1].querySelector('button').click()
  check(heads[0].nextElementSibling.hidden && !heads[1].nextElementSibling.hidden, '箭头展开错误')
  heads[1].nextElementSibling.querySelector('input').click()
  $('batch-apply').click()
  check(picks === 2 && state.exclusions.dirs.join('|') === 'D:/abc/A|D:/bcd/A', '跨目录同名勾选丢失')
  newRound()
  window.folio.invoke = originalInvoke
  check(!$('topbar') && !$('global-search'), '全局旧页眉仍在')

  const conflict = { id: 'a', status: 'pending', confidenceTier: 'high', fileName: file.name, fromPath: file.path, targetPath: 'D:/示例/教学/课件/演出安排.pdf' }
  state.relatedNames = [{ labels: [file.name], members: [conflict, { ...conflict, id: 'b' }] }]
  showPage('collisions')
  renderCollisions([conflict])
  check(!$('related-names').children.length && $('conflict-list').children.length === 1, '冲突清单重复')
  renderCollisions([])
  check(!$('conflict-list').children.length && $('related-names').children.length === 1, '同名核对重复')

  state.taskId = 'demo'
  state.taskStatus = 'ready'
  state.proposals = state.relatedNames[0].members
  const patches = []
  const opened = []
  window.folio.invoke = async (action, body) => {
    if (action.endsWith('/open')) opened.push(action)
    if (action.startsWith('PATCH')) patches.push(body.operations)
    return { status: 200, body: { applied: 2, items: action.endsWith('/proposals') ? state.proposals :
      action.endsWith('/conflicts') ? state.conflicts : [],
      rangeRoots: (state.previewScopeRoots.length ? state.previewScopeRoots : ['D:/示例']).map(path => ({ path })), status: 'ready' } }
  }
  $('related-all').click()
  const moving = $('related-move').onclick()
  $('retarget-path').value = 'D:/示例/活动'
  $('retarget-form').requestSubmit()
  await moving
  check(patches[0][0].op === 'setTarget' && patches[0][0].proposalIds.join() === 'a,b', '批量改目录范围不正确')
  $('related-all').click()
  $('related-rename').click()
  const names = $('name-list').querySelectorAll('input[type=text]')
  check(names.length === 2, '没有正文建议时无法批量改名')
  names.forEach((input, i) => { input.value = '演出' + i; input.oninput() })
  await $('name-apply').onclick()
  check(patches[1].length === 2 && patches[1][1].fileStem === '演出1' && patches[1][1].proposalIds.join() === 'b', '改名建议错误')
  showPage('organize')
  showStep(3)
  const preview = $('preview-groups')
  const rows = preview.querySelectorAll('.proposal')
  check(!$('topbar') && !$('stepbar'), '整理页仍显示顶部标题或步骤条')
  check(!$('refresh-preview') && !$('preview-selection-summary') && !$('preview-execute-note'), '已删除的预览信息仍存在')
  check(getComputedStyle($('preview-toolbar')).position === 'sticky' &&
    $('execute-confirmed').parentElement.parentElement === $('preview-toolbar'), '预览操作区未吸顶或布局错误')
  check(rows[0].querySelector('.row-actions button.btn-primary')?.textContent === '改目标…', '改目标按钮未突出显示')
  check(!$('preview-summary').textContent.includes('未归类项可改目标'), '预览摘要仍显示未归类提示')
  rows[0].click()
  check(rows[0].classList.contains('is-inspected'), '依据未高亮')
  check($('drawer-actions').children.length === 4 && $('drawer-actions').nextElementSibling === $('drawer-body'), '依据操作位置错误')
  $('drawer-close').click()
  rows[1].querySelector('.row-actions button:last-child').click()
  await new Promise(resolve => setTimeout(resolve, 210))
  check($('drawer').classList.contains('is-open') && !$('drawer').hidden && preview.querySelector('.is-inspected') === rows[1], '切换依据丢失高亮')
  $('drawer-close').click()
  check(!preview.querySelector('.is-inspected'), '关闭后仍高亮')
  const suggestion = { ...conflict, id:'suggestion', fromPath:'D:/示例/123.md',
    targetPath:'D:/示例/教学/123.md', snippet:'课程实验报告' }
  state.suggestNamesFromContent = true
  reviewNames([suggestion])
  const entry = $('name-list').querySelector('.rename-entry')
  check(entry.querySelector('.movement-target').textContent === '教学' &&
    entry.querySelector('input[type=text]').value === '课程实验报告', '建议名列表缺少目录或输入框')
  await entry.querySelector('button').onclick()
  check(opened.at(-1) === 'POST /v1/tasks/demo/proposals/suggestion/open' && patches.length === 2,
    '打开建议文件应使用原建议 ID 且不提交改名')
  const cancelled = new Promise(resolve => $('name-dialog').addEventListener('close', resolve, { once:true }))
  $('name-cancel').click()
  await cancelled
  state.conflicts = [{ ...conflict, id: 'collision', proposalId: 'b', resolved: false }]
  renderReviews()
  check(!state.relatedNames.length && !$('review-conflicts').hidden && !$('preview-card').closest('.page').hidden, '冲突重复或自动跳转')
  $('review-conflicts').click()
  check($('conflict-list').querySelector('.movement-target') && $('related-tab').disabled, '同名冲突未使用整理列表')
  $('collision-back').click()
  state.conflicts = []
  check(rows[0].querySelector('.movement-source').textContent === '根目录', '未省略共同目录')
  const failed = movementLine(file.path, 'D:/示例/目标/新名.pdf', ['D:/示例'], 'failed')
  check(failed.querySelector('.movement-title').textContent === file.name && failed.textContent.includes('未移动'), '失败项误报已移动')
  showStep(4)
  state.resultTree = buildResultTree([{ result: 'success', fromPath: file.path, toPath: conflict.targetPath }], ['D:/示例'])
  selectResultFolder(state.resultTree)
  const tree = $('result-category-list')
  tree.querySelector('.folder-toggle').click()
  for (let i = 0; i < 2; i++) {
    tree.querySelector('.folder-row .category').dispatchEvent(new MouseEvent('click', { detail: 1 }))
  }
  check(!tree.querySelector('.folder-children').hidden, '目录双击未展开')
  $('result-items').querySelector('.result-directory').dispatchEvent(new MouseEvent('dblclick'))
  check($('result-items').textContent.includes(file.name), '子目录未直接列出文件')
  const paths = $('result-items').querySelector('details')
  paths.querySelector('summary').click()
  check(paths.open && paths.textContent.includes(conflict.targetPath), '未展示完整路径')
  $('result-back').click()
  check(state.resultFolder.label === '教学', '返回上级失败')
  showStep(3)
  const drawer = $('drawer-body')
  const sample = { ...conflict, confidenceTier: 'low', targetPath: 'D:/示例/未归类/实验3.docx',
    reason: '文件名指向「未归类」；模型建议', confidenceEvidence: {
      code: 'conflict', source: 'body', snapshot: '实验过程与实验结果',
      ruleReason: '正文用途指向「实验报告」，与候选冲突',
      excerpts: [{ label: '正文用途字段', start: 0, end: 4, text: '实验过程' },
        { label: '错误引文', start: 0, end: 4, text: '模型猜测' }],
    } }
  openDrawer(sample, rows[0])
  check(drawer.innerText.includes('实验报告') && !drawer.textContent.includes('文件名指向「未归类」'), '冲突解释不准确')
  check(drawer.querySelectorAll('details[open]').length === 3 &&
    drawer.innerText.includes('目标路径') && drawer.innerText.includes('实验过程与实验结果'), '依据详情未默认展开')
  check(drawer.querySelectorAll('blockquote').length === 1 && drawer.querySelector('blockquote').textContent === '实验过程', '未校验原文')
  $('drawer-close').click()
  const suggested = 'D:/示例/教学/反馈'
  openDrawer({ ...sample, taskId:state.taskId, confidenceEvidence: {
    ...sample.confidenceEvidence, suggestedDirectory:suggested,
  } }, rows[0])
  const adopt = drawer.querySelector('section button')
  check(adopt && drawer.textContent.includes(suggested), '复核没有显示候选目录')
  await adopt.onclick()
  check(patches.at(-1)[0].op === 'setTarget' && patches.at(-1)[0].targetPath === suggested, '未按预览操作采纳目录')
  check(explainTier({ code:'modelPurpose' }, '排练调度', '').includes('本地模型'), '模型语义定档原因缺失')
  // 同一任务的两个来源分别有 1、2 项冲突，同名组只在第二个来源核对。
  const roots = ['D:/甲', 'D:/乙']
  const make = (root, id, name, dir) => ({ ...conflict, id, fileName:name,
    fromPath: root + '/' + id + '/' + name, targetPath:root + '/' + dir + '/' + name })
  const group = ['c','d','e'].map(id => make(roots[1], id, '文档.txt', '共同'))
  const optional = ['f','g','h'].map(id => make(roots[1], id, '另一个.txt', id))
  const primary = make(roots[0], 'x', '文档.txt', '共同')
  state.proposals = [primary, ...group, ...optional, make(roots[0], 'y', '另一个.txt', 'y')]
  state.conflicts = [primary, group[1], group[2]].map(item => ({
    ...item, id:'conflict-' + item.id, proposalId:item.id, resolved:false, incoming:item,
  }))
  state.previewScopeRoots = roots
  state.sourceRoot = roots[0]
  renderPreview()
  check(pendingCollisions().length === 1 && !state.relatedNames.length, '第一个来源混入其他目录')
  $('source-tabs').children[1].click()
  check($('review-conflicts').textContent.includes('冲突 2 项') &&
    $('review-conflicts').textContent.includes('可选核对 1 组'), '未同时展示本目录的两类数量')
  $('review-conflicts').click()
  const groupCards = [...$('conflict-list').children]
  check(groupCards.length === 1 && groupCards[0].classList.contains('name-conflict-group') &&
    groupCards[0].textContent.includes('共 3 份同名文件') && !$('related-tab').disabled,
    '三份同名文件未合并为一张处理清单')
  const groupMembers = [...groupCards[0].querySelectorAll('.name-group-member')]
  check(groupMembers.length === 3 && groupMembers.every(row => row.querySelector('select')?.options.length === 2) &&
    groupMembers[0].querySelector('input[type=radio]').checked && groupMembers[0].querySelector('select').disabled,
    '同名组缺少逐份保留原名/留在原地/改名选项')
  $('conflict-list').querySelector('.btn-primary').click()
  const compareStay = $('compare-stay')
  check(compareStay.querySelectorAll('.name-group-member').length === 3 &&
    compareStay.querySelectorAll('input[type=radio]').length === 3, '对比预览缺少整组处理清单')
  const compareMembers = [...compareStay.querySelectorAll('.name-group-member')]
  compareMembers[1].querySelector('input[type=radio]').click()
  check(groupMembers[1].querySelector('input[type=radio]').checked &&
    !groupMembers[0].querySelector('select').disabled, '对比页切换保留原名未同步到处理清单')
  compareMembers[2].querySelector('select').value = 'rename'
  compareMembers[2].querySelector('select').onchange()
  check(groupMembers[2].querySelector('select').value === 'rename', '对比页处理方式未同步到处理清单')
  $('compare-dialog').close()
  $('collision-policy').value = 'skipFile'
  $('collision-policy').onchange()
  check(groupMembers[2].querySelector('select').value === 'stay' &&
    groupMembers[1].querySelector('input[type=radio]').checked, '批量留在原地未应用到同名组')
  $('collision-policy').value = 'keepBoth'
  $('collision-policy').onchange()
  check(groupMembers[0].querySelector('select').value === 'rename' &&
    groupMembers[2].querySelector('select').value === 'rename', '批量改名未应用到非保留原名文件')
  groupMembers[0].querySelector('.rename-group').click()
  check($('name-list').querySelectorAll('input[type=text]').length === 1 &&
    $('name-list').textContent.includes(group[0].fromPath), '组内自定义重命名范围错误')
  const cancelNames = new Promise(resolve => $('name-dialog').addEventListener('close', resolve, { once:true }))
  $('name-dialog').close()
  await cancelNames
  const compareHost = $('compare-files')
  const actionOn = (side, title) => [...compareHost.children[side].querySelectorAll('button')].find(b => b.textContent === title)
  const choose = (side, n) => {
    const picker = compareHost.children[side].querySelector('select')
    check(picker.options.length === 3 && !picker.options[n].disabled, '对比候选数量或禁用状态错误')
    picker.selectedIndex = n
    picker.onchange()
  }
  $('conflict-list').querySelector('.btn-primary').click()
  check($('compare-stay').querySelectorAll('.name-group-member').length === 3,
    '对比预览仍缺少整组处理清单')
  check(compareHost.querySelectorAll('.compare-target').length === 2 &&
    compareHost.querySelector('.compare-target').textContent.includes('共同'), '冲突对比缺少目标目录')
  choose(0, 2)
  choose(1, 0)
  check(compareHost.children[0].textContent.includes(group[2].fromPath) &&
    compareHost.children[1].textContent.includes(group[0].fromPath), '无法独立切换左右文件')
  check(compareHost.children[1].querySelector('select').options[2].disabled, '左右重复选择')
  actionOn(0, '重命名').click()
  check($('name-list').textContent.includes(group[2].fromPath), '重命名未使用切换后的文件')
  const changed = $('name-list').querySelector('input[type=text]')
  changed.value = '已改名'
  changed.oninput()
  const saved = new Promise(resolve => $('name-dialog').addEventListener('close', resolve, { once:true }))
  await $('name-apply').onclick()
  await saved
  check(patches.at(-1)[0].proposalIds.join() === 'e' && patches.at(-1)[0].fileStem === '已改名' &&
    !$('compare-dialog').open, '对比改名提交了错误的文件')
  $('related-tab').click()
  $('related-names').querySelector('button').click()
  choose(1, 2)
  check(compareHost.children[1].querySelector('.compare-target').title === 'D:/乙/h', '切换后目标目录不匹配')
  const moveOne = actionOn(1, '改目录').onclick()
  $('retarget-path').value = 'D:/乙/新目录'
  $('retarget-form').requestSubmit()
  await moveOne
  check(patches.at(-1)[0].proposalIds.join() === 'h', '对比改目录越过当前文件')
  const existing = { ...state.conflicts[1], targetPath:'D:/乙/已有/文档.txt', existing:{size:24, modifiedAt:'2026-01-01'} }
  compareConflict(existing, [existing])
  check(actionOn(1, '重命名').disabled && actionOn(1, '改目录').disabled && !actionOn(0, '重命名').disabled,
    '仅查看的目标文件不能被修改')
  $('compare-dialog').close()
  const existingCurrent = { ...make(roots[1], 'stay-incoming', '已有重名.txt', '根目录'),
    status:'conflict', snippet:'当前文件' }
  const existingConflict = { ...existingCurrent, id:'existing-conflict', proposalId:existingCurrent.id,
    originalTargetPath:roots[1] + '/未归类/已有重名.txt', targetPath:roots[1] + '/未归类/已有重名.txt',
    existing:{size:10, modifiedAt:'2026-01-01'}, resolved:false, strategy:null,
    incoming:{size:20, modifiedAt:'2026-01-01'} }
  state.proposals = [existingCurrent]
  state.conflicts = [existingConflict]
  state.previewScopeRoots = [roots[1]]
  state.sourceRoot = roots[1]
  state.taskStatus = 'ready'
  showPage('collisions')
  renderCollisions(pendingCollisions())
  const existingRow = $('conflict-list').querySelector('.stay-choice')
  check(existingRow.textContent.includes(existingCurrent.fromPath) &&
    existingRow.textContent.includes(existingConflict.originalTargetPath), '目标已有同名文件时未列出双方文件')
  const existingPick = existingRow.querySelector('select')
  check(existingPick?.options.length === 2 && existingPick.value === 'stay', '目标已有同名文件时缺少留在原地或重命名移入选项')
  existingPick.value = 'rename'
  existingPick.onchange()
  check(!existingRow.parentElement.querySelector('.rename-group').hidden, '重命名选项未显示自定义重命名入口')
  $('conflict-list').querySelector('button').click()
  const existingCompare = $('compare-stay').querySelector('select')
  check(existingCompare?.options.length === 2 && existingCompare.value === 'rename', '对比预览未同步重命名选项')
  existingCompare.value = 'stay'
  existingCompare.onchange()
  check($('conflict-list').querySelector('.stay-choice select').value === 'stay', '对比预览未同步留在原地选择')
  $('compare-dialog').close()
  const existingStrategy = $('conflict-list').querySelector('select')
  existingStrategy.value = 'keepBoth'
  existingStrategy.onchange()
  $('conflict-list').querySelector('button').click()
  check(!$('compare-stay').children.length, '改名策略不应显示留在原地选择')
  $('compare-dialog').close()
  existingStrategy.value = 'skipFile'
  existingStrategy.onchange()
  const existingStay = $('conflict-list').querySelector('.stay-choice select')
  existingStay.value = 'rename'
  existingStay.onchange()
  const conflictRequests = []
  const previousInvoke = window.folio.invoke
  window.folio.invoke = async (action, body) => {
    if (action === 'POST /v1/tasks/demo/conflicts/existing-conflict') {
      conflictRequests.push(body)
      return { status: 200, body: { ...existingConflict, resolved: true, strategy: body.strategy } }
    }
    return previousInvoke(action, body)
  }
  await $('apply-conflicts').onclick()
  check(conflictRequests.at(-1)?.strategy === 'keepBoth', '重命名移入应改为保留两份并改名处理')
  window.folio.invoke = previousInvoke
  showPage('organize')
  const original = make(roots[1], 'original', '记录.txt', '归档')
  const numbered = { ...make(roots[1], 'numbered', '记录.txt', '归档'), targetPath:roots[1] + '/归档/记录_1.txt', status:'pending' }
  state.proposals = [original, numbered]
  state.conflicts = [{ ...numbered, id:'auto', proposalId:numbered.id, originalTargetPath:original.targetPath, resolved:true, strategy:'keepBoth' }]
  renderCollisions(pendingCollisions())
  $('conflict-list').querySelector('.rename-group').click()
  const stems = [...$('name-list').querySelectorAll('input[type=text]')]
  check(stems.length === 2 && stems[0].value === '记录_1' && stems[1].value === '记录', '自动编号后缺少独立改名入口')
  stems.forEach((input,i) => { input.value = '记录' + i; input.oninput() })
  const savedPair = new Promise(resolve => $('name-dialog').addEventListener('close', resolve, { once:true }))
  await $('name-apply').onclick()
  await savedPair
  check(patches.at(-1).map(op => op.proposalIds[0] + op.fileStem).join() === 'numbered记录0,original记录1', '两份文件改名未独立提交')

  const groupProposals = ['ga', 'gb', 'gc'].map((id, index) => ({
    ...make(roots[1], id, '报告.txt', '归档'), status: index === 0 ? 'pending' : 'conflict',
  }))
  state.proposals = groupProposals
  state.conflicts = groupProposals.slice(1).map((item, index) => ({
    ...item, id: 'group-conflict-' + index, proposalId: item.id,
    originalTargetPath: groupProposals[0].targetPath, targetPath: groupProposals[0].targetPath,
    existing: null, resolved: false, strategy: null, incoming: { size: 1, modifiedAt: '2026-01-01' },
  }))
  state.sourceRoot = roots[1]
  state.previewScopeRoots = roots
  showPage('collisions')
  renderCollisions(pendingCollisions())
  const applyCalls = []
  const groupInvoke = window.folio.invoke
  window.folio.invoke = async (action, body) => {
    if (action === 'POST /v1/tasks/demo/conflict-groups/resolve') {
      applyCalls.push(body)
      return { status: 200, body: { items: [] } }
    }
    return groupInvoke(action, body)
  }
  const groupCard = $('conflict-list').querySelector('.name-conflict-group')
  const groupMemberRows = [...groupCard.querySelectorAll('.name-group-member')]
  groupMemberRows[1].querySelector('input[type=radio]').click()
  groupMemberRows[2].querySelector('select').value = 'rename'
  groupMemberRows[2].querySelector('select').onchange()
  await $('apply-conflicts').onclick()
  check(applyCalls.length === 1 && applyCalls[0].targetPath === groupProposals[0].targetPath &&
    applyCalls[0].entries.map(entry => entry.proposalId + ':' + entry.action).join() === 'ga:stay,gb:keep,gc:rename',
    '同名组未按整张清单一次提交')
  window.folio.invoke = groupInvoke
  showPage('organize')
  state.sourceRoot = null
  state.conflicts = []
  state.sourceRoot = roots[0]
  state.previewScopeRoots = roots
  state.folderTrail = []
  state.proposals = [
    { ...make(roots[0], 'one', 'abc.md', '教学'), topic:'教学', reason:'目标目录由用户指定', confidenceTier:'low', status:'confirmed' },
    { ...make(roots[0], 'two', 'def.md', '未归类'), topic:'未归类', confidenceTier:'low', status:'pending' },
    { ...make(roots[0], 'three', 'ghi.md', '未归类'), topic:'未归类', confidenceTier:'low', status:'excluded' },
    { ...make(roots[1], 'four', 'jkl.md', '教学'), topic:'教学', status:'confirmed' },
  ]
  state.category = 'unclassified'
  state.filter = 'review'
  renderPreview()
  check(!$('count-review').parentElement.hidden && state.visibleItems.length === 1, '需复核混入已排除文件')
  state.category = 'directory:d:/甲/教学'
  renderPreview()
  check($('count-review').parentElement.hidden && $('preview-groups').querySelector('.tier.reviewed'), '人工复核标识错误')
  check(executionPlan().items.length === 1 && !$('execute-confirmed').disabled, '已确认分类应能单独执行')
  state.proposals.push({ ...make(roots[0], 'five', 'xyz.md', '教学'), topic:'教学', status:'pending' })
  state.filter = 'reviewed'
  renderPreview()
  check(state.visibleItems.length === 1 && !$('execute-confirmed').disabled, '同类待确认不应阻塞已确认文件')
  state.proposals[0].attempted = true
  state.hasResult = true
  showStep(4)
  check(!$('continue-sources').hidden && !$('continue-sources').disabled, '未完成时缺少继续整理')
  $('continue-sources').click()
  check(state.step === 3 && state.visibleItems[0]?.id === 'five', '继续整理未回到原分类')
  state.taskStatus = 'completed'
  updateStepbar()
  check($('continue-sources').disabled, '完成后仍可继续整理')
  state.taskStatus = 'ready'
  state.hasResult = false
  state.category = 'excluded'
  renderPreview()
  check(state.visibleItems.length === 1 && state.visibleItems[0].id === 'three' &&
    $('category-list').lastElementChild.textContent.includes('已排除文件'), '排除项未单独置底')
  const restoreButton = [...$('preview-groups').querySelectorAll('button')].find(button => button.textContent === '恢复')
  await restoreButton.onclick({stopPropagation() {}})
  check(patches.at(-1)[0].op === 'restore' && patches.at(-1)[0].proposalIds.join() === 'three', '恢复提交了错误的文件')
  for (let i = 0; i < 80; i++) state.proposals.push(make(roots[0], 'sample' + i, 'test.md', '项目/目录' + i))
  const picking = askTargetDirectory([state.proposals[1]], roots[0] + '/未归类')
  $('retarget-toggle').click()
  const dirsList = $('retarget-suggestions')
  check(!dirsList.hidden && dirsList.scrollHeight > dirsList.clientHeight &&
    dirsList.textContent.includes('D:/乙/教学') && dirsList.textContent.includes('D:/甲/项目/目录79'), '分类下拉被输入框过滤或截断')
  $('retarget-path').value = '随意输入'
  $('retarget-path').dispatchEvent(new Event('input'))
  $('retarget-toggle').click()
  const lastDir = [...dirsList.children].find(button => button.textContent === 'D:/甲/项目/目录79')
  lastDir.click()
  check(dirsList.hidden && $('retarget-path').value === lastDir.textContent, '目录选择未写入路径')
  $('retarget-form').requestSubmit()
  check((await picking).targetPath === lastDir.textContent, '改目标未使用选中目录')
  const confirmDirs = Array.from({ length: 8 }, (_, i) => 'D:/甲/分类' + i)
  state.proposals = confirmDirs.map((_, i) => ({ ...make(roots[0], 'exec' + i, '文件' + i + '.txt', '分类' + i), status: 'confirmed' }))
  state.taskStatus = 'ready'
  state.category = null
  state.conflicts = []
  state.previewScopeRoots = ['D:/甲']
  state.sourceRoot = null
  const settingsInvoke = window.folio.invoke
  window.folio.invoke = async action => action === 'GET /v1/settings'
    ? { status: 200, body: { conflictPolicy: 'ask', undoWindowHours: 24,
      renameTemplate: '{name}_{n}{ext}', logRetentionDays: 30, exclusionRules: [] } }
    : { status: 200, body: {} }
  const executing = executeConfirmed()
  await new Promise(resolve => setTimeout(resolve, 10))
  const confirmText = $('confirm-body').textContent
  check(confirmDirs.every(dir => confirmText.includes(dir)) && !confirmText.includes('另有'), '确认执行弹窗未列出全部目标目录')
  $('confirm-cancel').click()
  await executing
  window.folio.invoke = settingsInvoke
  state.recordDetail = {
    task: { id: 'rec-1', status: 'completed', rangeRoots: [{ path: 'D:/示例' }] },
    page: { items: [{ executionId: 'batch-1', status: 'completed', finishedAt: new Date().toISOString(),
      counts: { success: 1, failed: 0 }, revert: null,
      items: [{ id: 'exec-1', proposalId: 'p-1', fromPath: 'D:/示例/a.txt', toPath: 'D:/示例/分类/a.txt',
        result: 'success', errorCode: null, message: null }] }] },
  }
  renderRecordDetail()
  check($('record-items').querySelector('.movement-header.result-columns') &&
    $('record-items').querySelector('.proposal.result-columns .movement') &&
    $('record-items').querySelector('.proposal.result-columns .tag-success'), '记录变更清单未沿用整理列表样式')
  check($('record-items').querySelector('.record-tree .folder-row'), '缺少记录目录树')
  const historyBatch = state.recordDetail.page.items[0]
  historyBatch.items = Array.from({ length: 251 }, (_, i) => ({
    ...historyBatch.items[0], id: 'internal-id-' + i, fromPath: 'D:/示例/文件' + i + '.txt', toPath: 'D:/示例/分类/文件' + i + '.txt',
  }))
  historyBatch.revert = { result: 'partially_completed', items: historyBatch.items.map((item, i) => ({
    executionItemId: item.id, result: i ? 'reverted' : 'notRecoverable', reason: i ? null : '文件内容已被修改',
  })) }
  renderRecordDetail()
  const undo = $('record-items').querySelector('.undo-report')
  check(undo.textContent.includes('文件0.txt') && undo.textContent.includes('文件内容已被修改') &&
    !undo.textContent.includes('internal-id') && undo.querySelectorAll('.result-row').length === 25, '撤销列表未直接显示文件、原因或分页')
  undo.querySelectorAll('.view-tab')[2].click()
  check(undo.querySelectorAll('.result-row').length === 1, '撤销结果筛选错误')
  notifyRevert(historyBatch.revert)
  check(!$('undo-notice').hidden && $('undo-notice').textContent.includes('250 项已还原'), '撤销通知缺失')
  $('undo-notice').hidden = true
  showPage('settings')
  function luminance(rgb) {
    return rgb.match(/\d+/g).slice(0, 3).reduce((sum, n, i) => {
      const value = Number(n) / 255
      const linear = value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4
      return sum + linear * [.2126, .7152, .0722][i]
    }, 0)
  }
  for (const theme of ['dark','light','system']) {
    $('theme-choice').value = theme
    $('theme-choice').dispatchEvent(new Event('change'))
    const expected = theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : theme
    check(localStorage.getItem('folio.theme') === theme && document.documentElement.dataset.theme === expected, '外观切换失败')
    const style = getComputedStyle(document.body)
    const bg = luminance(style.backgroundColor)
    const fg = luminance(style.color)
    check((bg < fg) === (expected === 'dark') && (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05) >= 4.5, '正文对比度不足')
  }
  const beforeTheme = document.documentElement.dataset.theme
  $('quick-theme').click()
  check(document.documentElement.dataset.theme !== beforeTheme && $('theme-choice').value === document.documentElement.dataset.theme, '快捷外观未同步')
  $('theme-choice').value = 'system'
  $('theme-choice').dispatchEvent(new Event('change'))
  renderHealth({ db: { ok: true }, model: { mode: 'rules', status: 'unavailable' }, version: '0.3.0' })
  check(!$('log').closest('details').open && $('health-overview').textContent.includes('本地规则') &&
    !$('health-overview').textContent.includes('不可用'), '运行状态未区分规则模式与模型故障')
  const tourCalls = []
  window.folio.invoke = async action => { tourCalls.push(action) }
  const originalTheme = document.documentElement.dataset.theme
  $('guide-replay').click()
  const welcome = $('virtual-tour').querySelector('.vt-welcome')
  check(welcome?.textContent.includes('新手引导') && document.activeElement === $('vt-start') &&
    document.querySelector('.app').inert && !$('vt-pick-dir'), '引导未先显示独立的开始提示')
  const bounds = welcome.getBoundingClientRect()
  check(Math.abs(bounds.left + bounds.width / 2 - innerWidth / 2) < 2 &&
    Math.abs(bounds.top + bounds.height / 2 - innerHeight / 2) < 2, '引导提示没有居中')
  $('virtual-tour').click()
  check($('vt-start') && !$('vt-pick-dir'), '点击背景误入演示')
  $('vt-exit').click()
  check($('virtual-tour').hidden && !document.querySelector('.app').inert, '跳过后未恢复原界面')
  $('guide-replay').click()
  $('vt-start').click()
  check($('vt-nav').textContent === $('nav').textContent && $('vt-folder-zone') &&
    $('vt-scan-options') && $('vt-one-off'), '引导导航与目录选择未使用新版结构')
  check(!$('virtual-tour').hidden && $('virtual-tour').textContent.includes('选择范围与隐私'),
    '新手引导未打开全屏虚拟整理页面')
  function checkDemoBanner() {
    const banner = $('virtual-tour').querySelector('.vt-banner')
    check(banner?.offsetHeight > 0 && banner.textContent.includes('新手引导 · 模拟操作') &&
      banner.textContent.includes('不会读取或移动你的文件') && banner.contains($('vt-exit')), '缺少常驻模拟操作说明')
  }
  checkDemoBanner()
  check($('vt-pick-dir').textContent.includes('选择示例文件夹'), '演示入口未明确提示使用示例文件')
  $('vt-pick-dir').click()
  check($('virtual-tour').querySelector('.vt-modal-label')?.textContent.includes('模拟操作') &&
    $('vt-pick-confirm').textContent.includes('示例文件夹'), '模拟选择窗口缺少引导标识')
  $('vt-pick-confirm').click()
  check($('vt-scan') && !$('vt-scan').disabled, '虚拟引导选择目录后未进入选好目录的页面')
  $('vt-scan').click()
  check($('virtual-tour').textContent.includes('分析文件'), '虚拟引导未进入扫描等待页面')
  $('vt-skip-scan').click()
  const previewGuide = $('virtual-tour').textContent
  check(previewGuide.includes('整理预览') && previewGuide.includes('重新选目录') &&
    previewGuide.includes('确认所选') && previewGuide.includes('批量改目录') &&
    previewGuide.includes('同名检查') && previewGuide.includes('执行已确认文件') &&
    previewGuide.includes('删除本次整理') && previewGuide.includes('改目标…') &&
    previewGuide.includes('依据'), '虚拟整理预览未介绍全部按钮')
  check($('vt-pointer') && document.querySelector('.vt-focus')?.id === 'vt-filter-row' &&
    $('virtual-tour').textContent.includes('缩小列表范围'), '预览引导第一步缺少箭头提示')
  $('vt-step-next-preview').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-confirm' &&
    $('virtual-tour').textContent.includes('勾选并确认所选') &&
    $('vt-step-next-preview').textContent.includes('确认所选'), '预览引导未分步指向确认所选')
  $('vt-step-next-preview').click()
  check(!$('vt-execute').disabled, '虚拟确认所选后执行按钮仍禁用')
  check(document.querySelector('.vt-focus')?.id === 'vt-retarget-selected' &&
    $('virtual-tour').textContent.includes('已确认 2 份文件'), '跟随引导确认所选后未进入下一分步')
  $('vt-step-next-preview').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-conflicts', '预览引导未指向同名检查')
  $('vt-step-next-preview').click()
  check($('vt-collision-row') && $('vt-pointer') &&
    $('virtual-tour').textContent.includes('保留并留在原地') &&
    $('virtual-tour').textContent.includes('保留两份并改名') &&
    $('virtual-tour').textContent.includes('自定义重命名'), '虚拟引导未展示同名处理页面')
  $('vt-step-next-collisions').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-collision-apply' &&
    $('virtual-tour').textContent.includes('批量选择策略'), '同名处理引导未指向应用按钮')
  $('vt-collision-compare').click()
  check($('virtual-tour').textContent.includes('同名文件对比') &&
    $('virtual-tour').textContent.includes('目标目录已有文件') &&
    $('virtual-tour').textContent.includes('本次将要移动的文件'), '同名处理页面缺少对比预览')
  $('vt-compare-keep-both').click()
  check(!$('vt-collision-strategy') || $('vt-collision-strategy').value === 'keepBoth', '对比预览选择策略未同步')
  $('vt-step-next-collisions').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-execute' &&
    $('virtual-tour').textContent.includes('同名冲突已处理') &&
    $('virtual-tour').textContent.includes('通知公告_2.docx'), '同名处理应用后未返回整理预览')
  $('vt-execute').click()
  check($('vt-confirm-exec')?.textContent === '模拟移动' && $('virtual-tour').textContent.includes('模拟移动示例文件'),
    '虚拟执行未打开确认弹窗')
  $('vt-confirm-exec').click()
  check($('virtual-tour').textContent.includes('执行结果') && $('vt-revert') && $('vt-continue'),
    '虚拟引导未进入执行结果页')
  check($('virtual-tour').querySelector('.record-tree').textContent.includes('学术科研'), '演示缺少真实分类目录树')
  $('virtual-tour').querySelector('.record-pane button').click()
  $('vt-revert').click()
  check($('vt-confirm-revert') && !$('virtual-tour').querySelector('.undo-list'), '撤销未先确认')
  $('vt-confirm-revert').click()
  check($('virtual-tour').querySelector('.undo-list').textContent.includes('实验报告.pdf'), '撤销结果缺少文件名')
  check($('virtual-tour').textContent.includes('已撤销'), '虚拟撤销未展示结果')
  $('vt-nav-settings').click()
  checkDemoBanner()
  $('vt-theme-choice').value = 'dark'
  $('vt-theme-choice').dispatchEvent(new Event('change'))
  check($('virtual-tour').dataset.theme === 'dark' && document.documentElement.dataset.theme === originalTheme,
    '演示改变了用户主题')
  check($('vt-pointer') && document.querySelector('.vt-focus')?.id === 'vt-model-source' &&
    $('virtual-tour').textContent.includes('选择分析方式'), '虚拟引导未分步串讲设置页')
  $('vt-step-next-settings').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-detect-model' &&
    $('virtual-tour').textContent.includes('检测本机模型'), '设置页引导未指向检测本机模型')
  $('vt-detect-model').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-model-actions',
    '设置页引导未进入其他配置操作')
  $('vt-step-next-settings').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-rule-template' &&
    $('virtual-tour').textContent.includes('重命名模板'), '设置页引导未跳转规则页并指向重命名模板')
  $('vt-step-next-rules').click()
  check(document.querySelector('.vt-focus')?.id === 'vt-rule-exclusions' &&
    $('virtual-tour').textContent.includes('长期排除名单'), '规则页引导未指向长期排除名单')
  $('vt-step-next-rules').click()
  check($('vt-continue') && $('virtual-tour').textContent.includes('执行结果'), '规则页引导未回到整理流程')
  $('vt-nav-records').click()
  check($('virtual-tour').textContent.includes('变更清单'), '虚拟引导未串讲记录页')
  check($('virtual-tour').querySelector('.undo-list'), '记录未同步撤销状态')
  $('vt-nav-organize').click()
  $('vt-continue').click()
  check(!$('vt-delete'), '执行过一批后仍可删除演示记录')
  $('vt-exit').click()
  $('guide-replay').click()
  $('vt-start').click()
  $('vt-nav-records').click()
  $('virtual-tour').querySelector('.btn-danger').click()
  $('vt-confirm-revert').click()
  check($('virtual-tour').querySelector('.undo-list').textContent.includes('文件内容已修改'),
    '示例记录没有在撤销结果中说明不可恢复原因')
  $('vt-nav-search').click()
  $('vt-search-input').value = '实验'
  $('vt-search-btn').click()
  check($('vt-search-result').textContent.includes('实验报告.pdf'), '示例查找未按关键词筛选')
  $('vt-nav-organize').click()
  $('vt-pick-example').click()
  $('vt-scan-options').querySelector('[value=document]').click()
  $('vt-exclude-ext').value = '.zip'
  $('vt-add-ext').click()
  $('vt-scan').click()
  $('vt-skip-scan').click()
  const media = $('virtual-tour').textContent
  check(!media.includes('实验报告.pdf') && media.includes('照片.png') && !media.includes('备份.zip'),
    '演示未按文件类型和排除项过滤')
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  check(!tourCalls.length, '引导触发真实请求 ' + tourCalls.join(','))
  check($('virtual-tour').hidden, '退出后虚拟引导仍显示')
  state.category = null
  state.previewScopeRoots = ['D:/示例']
  state.sourceRoot = null
  state.proposals = []
  state.counts = null
  state.dirs = ['D:/示例']
  renderPreview()
  const requests = []
  window.folio.invoke = async action => { requests.push(action) }
  $('restart-preview').click()
  check(state.step === 1 && !state.taskId && !state.dirs.length && !requests.length, '空预览无法安全返回授权页')
  check(!$('pick-dir').disabled && !$('auth-card').hidden, '无法重新选择目录')
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false })
  const root = process.env.FOLIO_TEST_RENDERER || 'src/renderer'
  await win.loadFile(path.resolve(root, 'index.html'))
  await win.webContents.executeJavaScript('(' + exercise.toString() + ')()')
  console.log('目录、冲突清单、查找对话和定位交互通过')
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
