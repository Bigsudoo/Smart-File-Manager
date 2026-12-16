// 用 Electron 隐藏窗口验证真实 DOM。仅模拟 IPC，不访问用户文件或模型。
const { app, BrowserWindow } = require('electron')
const path = require('node:path')
app.setPath('userData', path.resolve('.userdata-navigation'))
app.disableHardwareAcceleration()

async function exercise() {
  function check(value, message) {
    if (!value) throw new Error(message)
  }
  if ($('guide').open) $('guide-skip').click()
  const calls = []
  const file = { name: '演出安排.pdf', path: 'D:/示例/演出安排.pdf', fileId: 'one', actions: ['revealInFolder'] }
  window.folio = { invoke: async (action, body) => {
    calls.push({ action, body })
    return { status: 200, body: { items: action === 'POST /v1/search' ? [file] : [], revealed: true } }
  } }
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
  $('global-search').value = '演出'
  $('global-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  check(calls.at(-1).body.strategy === 'keyword', '整理页搜索策略改变')

  const conflict = { id: 'a', fileName: file.name, fromPath: file.path, targetPath: 'D:/示例/教学/课件/演出安排.pdf' }
  state.relatedNames = [{ labels: [file.name], members: [conflict, { ...conflict, id: 'b' }] }]
  showPage('collisions')
  renderCollisions([conflict])
  check(!$('related-names').children.length && $('conflict-list').children.length === 1, '冲突清单重复')
  renderCollisions([])
  check(!$('conflict-list').children.length && $('related-names').children.length === 1, '同名核对重复')

  showPage('organize')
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
  $('result-back').click()
  check(state.resultFolder.label === '教学', '返回上级失败')
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false })
  await win.loadFile(path.resolve('src/renderer/index.html'))
  await win.webContents.executeJavaScript('(' + exercise.toString() + ')()')
  console.log('目录、冲突清单、查找对话和定位交互通过')
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
