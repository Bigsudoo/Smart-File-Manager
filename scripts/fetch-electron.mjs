/**
 * 下载、校验并安装 Electron 运行时。
 *
 * 背景：
 * 1. 官方 `electron/install.js` 在 pnpm 符号链接布局下解析不到 `@electron/get`（MODULE_NOT_FOUND）；
 * 2. 直接抓镜像 zip 可行，但必须校验 SHA256 —— 网络中断会留下"尺寸看着像对"的坏包。
 *
 * 用法：`pnpm fetch:electron`
 * 缓存：默认 `D:\tools\electron-cache`（ELECTRON_CACHE 覆盖）
 * 镜像：默认 npmmirror（ELECTRON_MIRROR 覆盖）
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const electronDir = join(projectRoot, 'node_modules', 'electron')
const distDir = join(electronDir, 'dist')
const pathFile = join(electronDir, 'path.txt')

const { version: packageVersion } = JSON.parse(await readFile(join(electronDir, 'package.json'), 'utf8'))
// 支持临时降级/升级试用：`node scripts/fetch-electron.mjs 38.8.6`
const electronVersion = process.argv[2] ?? process.env.ELECTRON_VERSION ?? packageVersion
const assetName = `electron-v${electronVersion}-${process.platform}-${process.arch}.zip`
const mirror = (process.env.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/').replace(/\/+$/, '')
const cacheDir = process.env.ELECTRON_CACHE ?? 'D:\\tools\\electron-cache'
const zipPath = join(cacheDir, assetName)
const zipUrl = `${mirror}/${electronVersion}/${assetName}`
const shasumsUrl = `${mirror}/${electronVersion}/SHASUMS256.txt`

console.log(`Electron ${electronVersion} (${process.platform}-${process.arch})`)
console.log(`下载地址：${zipUrl}`)

async function sha256(filePath) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

async function expectedHash() {
  try {
    const response = await fetch(shasumsUrl)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const text = await response.text()
    const line = text.split(/\r?\n/).find((row) => row.includes(assetName))
    if (!line) throw new Error('清单中没有该文件')
    return line.trim().split(/\s+/)[0].toLowerCase()
  } catch (error) {
    console.warn(`无法获取官方校验值（${error.message}），将跳过 SHA256 校验`)
    return null
  }
}

async function download() {
  const started = Date.now()
  const response = await fetch(zipUrl, { redirect: 'follow' })
  if (!response.ok || response.body === null) throw new Error(`下载失败：HTTP ${response.status}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(zipPath))
  const info = await stat(zipPath)
  console.log(`下载完成：${(info.size / 1024 / 1024).toFixed(1)} MB，用时 ${((Date.now() - started) / 1000).toFixed(1)}s`)
}

await mkdir(cacheDir, { recursive: true })
const expected = await expectedHash()

const cached = await stat(zipPath).catch(() => null)
let hashOk = false
if (cached) {
  const actual = await sha256(zipPath)
  hashOk = expected !== null && actual === expected
  console.log(`已有缓存：${(cached.size / 1024 / 1024).toFixed(1)} MB，校验${hashOk ? '通过' : '未通过'}`)
  if (!hashOk) await rm(zipPath, { force: true })
}

if (!hashOk) {
  await download()
  if (expected !== null) {
    const actual = await sha256(zipPath)
    if (actual !== expected) {
      await rm(zipPath, { force: true })
      throw new Error(`SHA256 校验失败：期望 ${expected}，实际 ${actual}。网络可能中断，请重试。`)
    }
    console.log('SHA256 校验通过')
  }
}

await rm(distDir, { recursive: true, force: true })
await mkdir(distDir, { recursive: true })
const extract = spawnSync('tar', ['-xf', zipPath, '-C', distDir], { stdio: 'ignore' })
if (extract.status !== 0) {
  throw new Error(`解压失败（tar ${extract.status}）。手动解压：Expand-Archive -Path "${zipPath}" -DestinationPath "${distDir}" -Force`)
}

const exeName = process.platform === 'win32' ? 'electron.exe' : 'electron'
const exeStat = await stat(join(distDir, exeName)).catch(() => null)
if (!exeStat) throw new Error(`解压后未找到 ${exeName}`)

await writeFile(pathFile, exeName, 'ascii')
console.log(`安装完成：${join(distDir, exeName)}`)
console.log('下一步：pnpm build && pnpm start')
