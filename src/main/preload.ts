/// <reference lib="dom" />
/**
 * preload 桥：渲染层唯一的能力入口。
 *
 * 依据 AGENTS.md 分层约束：
 * - 渲染层没有 Node 能力，只能调用这里暴露的 `invoke`；
 * - 动作必须命中 `src/main/routes.ts` 的白名单，主进程做权威校验（未登记一律拒绝）。
 *
 * 为什么这里只校验“形状”而不复制白名单：
 * - 该文件会被编译成 CommonJS 供 `webPreferences.sandbox: true` 使用（ADR-001 §1.3），
 *   而沙箱化的 preload 只能 `require('electron')` 等少数内建模块，无法 require 本地的 routes.ts；
 * - 若把白名单复制过来，两份清单必然漂移。因此白名单唯一真源留在主进程，
 *   preload 只做低成本的格式拦截，`test/channels.spec.ts` 里用契约测试兜住通道名一致性。
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'

/** 与 `src/main/routes.ts` 的 `INVOKE_CHANNEL` 保持一致（契约测试会比对）。 */
const INVOKE_CHANNEL = 'folio/invoke'

/** 与 `routes.ts` 的 `parseAction` 同构：`METHOD /v1/...`。 */
const ACTION_PATTERN = /^[A-Z]+\s+\/\S*$/

// FR-01：拖入只为本次系统选择器定位。路径不交给网页，也不计入已授权目录。
let pendingDirectory = ''
window.addEventListener('drop', event => {
  if (!event.isTrusted || !(event.target instanceof Element) || !event.target.closest('#folder-zone')) return
  const items = event.dataTransfer?.items
  if (!items || items.length !== 1 || !items[0]?.webkitGetAsEntry()?.isDirectory) return
  const file = items[0].getAsFile()
  if (!file) return
  pendingDirectory = webUtils.getPathForFile(file)
  setTimeout(() => { pendingDirectory = '' }, 0)
}, true)

const folioApi = {
  invoke(action: string, payload?: unknown): Promise<unknown> {
    if (typeof action !== 'string' || !ACTION_PATTERN.test(action.trim())) {
      return Promise.reject(new Error(`未允许的调用：${String(action)}`))
    }
    if (action.trim() === 'POST /v1/system/pick-directory') {
      const { title, multi, listChildren } = (payload ?? {}) as Record<string, unknown>
      const initialDirectory = multi && listChildren ? pendingDirectory : ''
      pendingDirectory = ''
      payload = { title, multi, listChildren, ...(initialDirectory ? { initialDirectory } : {}) }
    }
    return ipcRenderer.invoke(INVOKE_CHANNEL, action, payload)
  },
}

contextBridge.exposeInMainWorld('folio', folioApi)

export type FolioApi = typeof folioApi
