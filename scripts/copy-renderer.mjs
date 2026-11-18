/**
 * 构建后处理：
 * 1. 把渲染层静态文件复制到 dist/renderer；
 * 2. 把 preload 的 CommonJS 产物改名为 .cjs —— `webPreferences.sandbox: true` 要求 preload 是
 *    CommonJS，而 package.json 声明了 `"type": "module"`，所以扩展名必须显式区分。
 */

import { access, cp, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(here, '..')

// 1. 渲染层
const rendererSource = join(projectRoot, 'src', 'renderer')
const rendererTarget = join(projectRoot, 'dist', 'renderer')
await mkdir(rendererTarget, { recursive: true })
await cp(rendererSource, rendererTarget, { recursive: true })
console.log(`渲染层已复制：${rendererSource} -> ${rendererTarget}`)

// 2. preload 改名（顺带清掉旧版 ESM 产物）
const preloadJs = join(projectRoot, 'dist', 'main', 'preload.js')
const preloadCjs = join(projectRoot, 'dist', 'main', 'preload.cjs')
await rm(join(projectRoot, 'dist', 'main', 'preload.mjs'), { force: true })
try {
  await access(preloadJs)
  await rm(preloadCjs, { force: true })
  await rename(preloadJs, preloadCjs)
  console.log(`preload 已改为 CommonJS：${preloadCjs}`)
} catch {
  console.warn('未找到 dist/main/preload.js，跳过 preload 改名')
}
