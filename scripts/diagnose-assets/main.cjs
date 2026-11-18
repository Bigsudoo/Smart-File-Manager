const { app } = require('electron')
const fs = require('fs')
const path = require('path')

app.whenReady().then(() => {
  fs.writeFileSync(path.join(__dirname, 'ready.txt'), 'ready ' + process.versions.electron)
  app.exit(0)
})
