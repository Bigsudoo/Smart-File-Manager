// FR-01：用本地测试目录模拟拖放，拦截系统对话框并返回取消。
const {app, BrowserWindow, ipcMain} = require('electron')
const path = require('node:path')
const assert = require('node:assert/strict')
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const dist = path.resolve(process.env.FOLIO_TEST_RENDERER || 'dist/renderer')
  const win = new BrowserWindow({
    width: 1180, height: 760, show: false,
    webPreferences: { preload: path.resolve(dist, '../main/preload.cjs'), contextIsolation: true, sandbox: true },
  })
  const picks = []
  const action = 'POST /v1/system/pick-directory'
  ipcMain.handle('folio/invoke', (_, method, payload) => {
    if (method === action) picks.push(payload)
    return { status: 200, body: { canceled: true, items: [], exclusionRules: [], mode: 'rules' } }
  })
  const web = win.webContents
  const run = code => web.executeJavaScript(code)
  await win.loadFile(path.join(dist, 'index.html'))
  await run("if (!$('virtual-tour').hidden) $('vt-exit').click();state.dirs=['已有目录'];renderDirs()")
  const { x, y } = await run("(() => { const {x,y}= $('folder-zone').getBoundingClientRect(); return {x:x+30,y:y+30} })()")
  const fixture = path.resolve('test')
  web.debugger.attach('1.3')
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await web.debugger.sendCommand('Input.dispatchDragEvent', {
      type, x, y, data: { items: [], files: [fixture], dragOperationsMask: 1 },
    })
  }
  await run("window.folio.invoke('POST /v1/system/pick-directory',{multi:true,listChildren:true,initialDirectory:'伪造路径'})")
  assert.equal(picks.length, 2)
  assert.equal(picks[0].initialDirectory, fixture)
  assert.equal(picks[1].initialDirectory, undefined)
  assert.deepEqual(await run('state.dirs'), ['已有目录'])
  web.debugger.detach()
  console.log('拖放定位、取消授权、初始路径隔离通过')
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
