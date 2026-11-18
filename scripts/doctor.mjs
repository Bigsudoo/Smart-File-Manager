/**
 * 环境自检：Electron 安装是否完好。
 *
 * 背景：Electron 的 index.js 读取 `node_modules/electron/path.txt` 后拼出
 * `dist/<内容>`，只要内容带一个换行（例如 PowerShell 的 Set-Content 默认行为），
 * 路径就变成 `dist\electron.exe\r\n`，它会误判"未安装"并尝试重新下载。
 * 这个脚本把这类问题挡在启动之前。
 *
 * 用法：`pnpm doctor`
 */

import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const electronDir = join(projectRoot, 'node_modules', 'electron')
const failures = []

function check(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`)
  } else {
    console.log(`  ✗ ${message}`)
    failures.push(message)
  }
}

console.log('Electron 安装自检')

const pkg = JSON.parse(await readFile(join(electronDir, 'package.json'), 'utf8'))
console.log(`  版本：${pkg.version}`)

const pathTxt = await readFile(join(electronDir, 'path.txt'), 'utf8').catch(() => null)
check(pathTxt !== null, 'path.txt 存在')
check(pathTxt === 'electron.exe', 'path.txt 内容精确为 electron.exe（无换行/空格）')

const exePath = join(electronDir, 'dist', 'electron.exe')
const exeStat = await stat(exePath).catch(() => null)
check(exeStat !== null && exeStat.size > 10 * 1024 * 1024, 'dist/electron.exe 存在且大小正常')

const versionFile = await readFile(join(electronDir, 'dist', 'version'), 'utf8').catch(() => null)
if (versionFile?.trim() === pkg.version) {
  check(true, `dist/version 与包版本一致（${pkg.version}）`)
} else {
  console.log(`  ⚠ dist/version=${versionFile?.trim() ?? '(缺失)'}，与包版本 ${pkg.version} 不一致（降级试用中可忽略）`)
}

const icu = await stat(join(electronDir, 'dist', 'icudtl.dat')).catch(() => null)
check(icu !== null, 'dist/icudtl.dat 存在（缺失会导致 ICU 初始化失败）')

const build = await stat(join(projectRoot, 'dist', 'main', 'index.js')).catch(() => null)
check(build !== null, 'dist/main/index.js 存在（已执行 pnpm build）')

const preload = await stat(join(projectRoot, 'dist', 'main', 'preload.cjs')).catch(() => null)
check(preload !== null, 'dist/main/preload.cjs 存在（sandbox:true 下 preload 必须是 CommonJS）')

if (failures.length > 0) {
  console.error(`\n自检失败 ${failures.length} 项。修复建议：`)
  console.error('  · path.txt 损坏：pnpm fetch:electron')
  console.error('  · dist 缺失：pnpm fetch:electron')
  console.error('  · dist/main 缺失：pnpm build')
  process.exit(1)
}

console.log('\n自检通过，可以执行 pnpm start')
