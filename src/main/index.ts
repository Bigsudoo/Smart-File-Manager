/**
 * Electron 主进程入口。
 *
 * 顺序遵循 ADR-002 §7「启动顺序」：
 * 初始化 DB → 恢复事务 → 建立 IPC → 创建窗口。
 *
 * 启动诊断：main 进程的 console 输出在 Windows 上不一定可见，
 * 因此把关键步骤与异常追加写入日志文件（FOLIOMIND_STARTUP_LOG 可覆盖路径）。
 *
 * 冒烟模式：设置 FOLIOMIND_SMOKE=1 时不创建窗口，只执行 DB/恢复/分发器装配，
 * 记录结果后退出——用于在无图形界面的环境里验证主进程链路。
 */

import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray, type OpenDialogOptions } from 'electron'
import { appendFileSync, mkdirSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DomainError } from '../domain/errors.ts'
import { resolveProposalOpenPath } from '../domain/open-proposal.ts'
import { createDispatcher } from './dispatch.ts'
import { formatDirectoryPick } from './directory-picker.ts'
import { detectIntegrityLevel } from './integrity.ts'
import { pruneOldLogs } from './log-retention.ts'
import { shouldNotify } from './notify-policy.ts'
import { createAppContext } from './service-factory.ts'
import { clearApplicationLogs } from '../domain/application-logs.ts'
import { INVOKE_CHANNEL, type SystemHooks } from './routes.ts'

let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let logPath: string | null = null

/** 托盘图标（16×16 PNG，深蓝渐变），避免依赖外部资源文件。 */
const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAACMklEQVR4nBXMgcWuAABA0bfMTyISkYhEJJoiEpGIRCQi0Z53jft8Z4Dz76/HoMewx6jHuMekx7THrMe8x6LHsseqx7rHpse2x67Hf38DBgOGA0YDxgMmA6YDZgPmAxYDlgNWA9YDNgO2A3bDLxgxGDEcMRoxHjEZMR0xGzEfsRixHLEasR6xGbEdsRt/wYTBhOGE0YTxhMmE6YTZhPmExYTlhNWE9YTNhO2E3fQLZgxmDGeMZoxnTGZMZ8xmzGcsZixnrGasZ2xmbGfs5l+wYLBguGC0YLxgsmC6YLZgvmCxYLlgtWC9YLNgu2C3/IIVgxXDFaMV4xWTFdMVsxXzFYsVyxWrFesVmxXbFbv1F2wYbBhuGG0Yb5hsmE6YbZhvWGxYblhtWG/YbNhu2G2/YMdgx3DHaMd4x2THdMdsx3zHYsdyx2rHesdmx3bHbv8FBwYHhgdGB8YHJgemB2YH5gcWB5YHVgfWBzYHtgd2xy84MTgxPDE6MT4xOTE9MTsxP7E4sTyxOrE+sTmxPbE7f8GFwYXhhdGF8YXJhemF2YX5hcWF5YXVhfWFzYXthd31C24MbgxvjG6Mb0xuTG/MbsxvLG4sb6xurG9sbmxv7O5f8GDwYPhg9GD8YPJg+mD2YP5g8WD5YPVg/WDzYPtg9/yCF4MXwxejF+MXkxfTF7MX8xeLF8sXqxfrF5sX2xe79xd8GHwYfhh9GH+YfJh+mH2Yf1h8WH5YfVh/2HzYfth9+B9acpUfIlqFsAAAAABJRU5ErkJggg=='

function log(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}\n`
  try {
    if (logPath !== null) {
      mkdirSync(dirname(logPath), { recursive: true })
      appendFileSync(logPath, line, 'utf8')
      return
    }
  } catch {
    // 日志失败不能影响主流程
  }
  console.log(line.trim())
}

function resolveLogPath(): string {
  return process.env.FOLIOMIND_STARTUP_LOG ?? join(app.getPath('userData'), 'startup.log')
}

async function bootstrap(): Promise<void> {
  logPath = resolveLogPath()
  log(`bootstrap start; userData=${app.getPath('userData')}; log=${logPath}`)
  const integrity = detectIntegrityLevel()
  log(`integrity level: ${integrity}`)

  const context = createAppContext(join(app.getPath('userData'), 'folio.db'))
  log('database opened')

  // 恢复必须在接受任何 IPC 之前完成（ADR-002 §5.1 第 2 步）。
  const recovery = await context.service.recover()
  log(`recovery done: scanned=${recovery.scanned} completed=${recovery.completed} rolledBack=${recovery.rolledBack} unknown=${recovery.unknown} anomalies=${recovery.anomalies.length}`)

  // 日志保留：只清理应用自己的旧 *.log（FR-17 logRetentionDays）。
  const retentionDays = context.service.getSettings().logRetentionDays
  const pruned = await pruneOldLogs(dirname(logPath), retentionDays, { keepPath: logPath })
  if (pruned.removed.length > 0) {
    log(`log retention: removed ${pruned.removed.length} old log(s) older than ${retentionDays}d`)
  }

  // 系统能力：目录选择器只通过系统对话框返回路径（FR-01、IF-02），用户取消不算错误。
  const systemHooks: SystemHooks = {
    // 真实版本号（来自 package.json），health 展示用；不在领域层读 Electron。
    appVersion: app.getVersion(),
    async pickDirectory(options) {
      const multi = options.multi === true
      const dialogOptions: OpenDialogOptions = {
        title: options.title ?? '选择要整理的目录',
        properties: multi ? ['openDirectory', 'multiSelections'] : ['openDirectory'],
      }
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions)
      return formatDirectoryPick(result.canceled, result.filePaths, multi)
    },
    async saveTextFile(options) {
      const extension = options.fileName.split('.').pop() ?? 'csv'
      const dialogOptions = {
        title: '导出变更清单',
        defaultPath: join(app.getPath('documents'), options.fileName),
        filters: [
          {
            name: extension === 'jsonl' ? 'JSON Lines' : 'CSV',
            extensions: [extension],
          },
        ],
      }
      const result = mainWindow
        ? await dialog.showSaveDialog(mainWindow, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)
      if (result.canceled || !result.filePath) {
        return { canceled: true, path: null }
      }
      await writeFile(result.filePath, options.content, 'utf8')
      return { canceled: false, path: result.filePath }
    },
    async revealPath(path) {
      if (typeof path !== 'string' || path.trim() === '') return { revealed: false }
      try {
        // 只定位，不打开文件内容、不移动/删除（FR-14）。
        shell.showItemInFolder(path)
        return { revealed: true }
      } catch {
        return { revealed: false }
      }
    },
    async openProposalFile(task, proposalId, existingConflictId) {
      const file = await resolveProposalOpenPath(context.db, task, proposalId, context.policy, existingConflictId)
      const error = await shell.openPath(file)
      if (error) throw new DomainError('E_PERMISSION_DENIED', '系统无法打开此文件，请检查默认应用和访问权限')
      return { opened: true }
    },
    async openSearchFile(path) {
      const error = await shell.openPath(path)
      if (error) throw new DomainError('E_PERMISSION_DENIED', '系统无法打开此文件，请检查默认应用和访问权限')
      return { opened: true }
    },
    async clearApplicationLogs() {
      const result = await clearApplicationLogs(app.getPath('userData'))
      if (logPath && logPath !== join(app.getPath('userData'), 'startup.log')) {
        result.failed.push('启动日志使用自定义位置')
      }
      return result
    },
    async notify(options) {
      const settings = context.service.getSettings()
      if (!shouldNotify(settings.incrementalNotify)) {
        log(`notify skipped: mode=${settings.incrementalNotify}`)
        return { shown: false }
      }
      if (!Notification.isSupported()) {
        log('notify skipped: notifications unsupported by this system')
        return { shown: false }
      }
      try {
        new Notification({ title: options.title, body: options.body ?? '' }).show()
        log(`notify shown: ${options.title}`)
        return { shown: true }
      } catch (error) {
        log(`notify failed: ${error instanceof Error ? error.message : String(error)}`)
        return { shown: false }
      }
    },
  }

  const invoke = createDispatcher(context.service, systemHooks)
  ipcMain.handle(INVOKE_CHANNEL, async (_event, action: string, payload: unknown) => invoke(action, payload))
  log('ipc dispatcher registered')

  if (process.env.FOLIOMIND_SMOKE === '1') {
    const health = await invoke('GET /v1/health')
    log(`smoke health: status=${health.status} body=${JSON.stringify(health.body)}`)
    context.db.close()
    log('smoke mode finished, quitting')
    app.exit(0)
    return
  }

  mainWindow = new BrowserWindow({
    autoHideMenuBar: true,
    width: 1180,
    height: 760,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // preload 是 CommonJS 产物（dist/main/preload.cjs），满足 sandbox: true 的要求（ADR-001 §1.3）。
      sandbox: true,
      preload: join(import.meta.dirname, 'preload.cjs'),
    },
  })
  mainWindow.once('ready-to-show', () => {
    const win = mainWindow
    win?.show()
    log('window shown')
    if (integrity === 'low' && win) {
      log('integrity warning: low integrity, file writes may be blocked')
      void dialog.showMessageBox(win, {
        type: 'warning',
        title: '权限受限',
        message: '当前以受限权限运行，可能无法写入目标目录',
        detail:
          '检测到进程处于 Low 完整性（常见于杀毒软件的「应用沙箱 / 文档保护」）。' +
          '请以管理员身份运行 FolioMind，或在杀毒软件中将本程序加入信任区。',
        buttons: ['知道了'],
      })
    }
  })
  await mainWindow.loadFile(join(import.meta.dirname, '..', 'renderer', 'index.html'))
  log('renderer loaded')

  // FR-16：托盘只提供"打开/退出"入口，不改变现有窗口关闭行为。
  try {
    tray = new Tray(nativeImage.createFromDataURL(TRAY_ICON_DATA_URL))
    tray.setToolTip('FolioMind')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '打开 FolioMind',
          click: () => {
            mainWindow?.show()
            mainWindow?.focus()
          },
        },
        { type: 'separator' },
        { label: '退出', click: () => app.quit() },
      ]),
    )
    tray.on('double-click', () => {
      mainWindow?.show()
      mainWindow?.focus()
    })
    log('tray created')
  } catch (error) {
    log(`tray failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  app.on('before-quit', () => {
    tray?.destroy()
    tray = null
    context.db.close()
    log('database closed')
  })
}

app.whenReady().then(bootstrap).catch((error: unknown) => {
  log(`bootstrap failed: ${error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error)}`)
  console.error('启动失败', error)
  app.exit(1)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
