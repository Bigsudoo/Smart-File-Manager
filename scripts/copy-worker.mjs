/** 构建后处理：把 worker 脚本复制到 dist/worker（tsc 只编译 .ts）。 */

import { cp, mkdir, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = join(here, '..')

const source = join(projectRoot, 'src', 'worker')
const target = join(projectRoot, 'dist', 'worker')
await mkdir(target, { recursive: true })
await cp(source, target, { recursive: true })
console.log(`worker 已复制：${source} -> ${target}`)

const sharedSource = join(projectRoot, 'src', 'shared')
const sharedTarget = join(projectRoot, 'dist', 'shared')
await mkdir(sharedTarget, { recursive: true })
await cp(sharedSource, sharedTarget, { recursive: true })
console.log(`shared 模块已复制：${sharedSource} -> ${sharedTarget}`)

const pdfSource = process.env.FOLIOMIND_PDFJS_DIR ?? 'D:/tools/folio-pdf-runtime/node_modules/pdfjs-dist'
if (existsSync(join(pdfSource, 'legacy/build/pdf.mjs'))) {
  const pdfTarget = join(sharedTarget, 'pdfjs')
  await mkdir(join(pdfTarget, 'legacy/build'), { recursive: true })
  for (const name of ['LICENSE', 'cmaps', 'standard_fonts', 'legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs']) {
    await cp(join(pdfSource, name), join(pdfTarget, name), { recursive: true })
  }
  console.log('PDF.js 已随应用部署')
} else {
  console.warn('PDF.js 未安装，PDF 文字层功能将降级。可执行 pnpm fetch:pdf 后重新构建。')
}

const legacyTarget = join(sharedTarget, 'legacy-office/node_modules')
const wordSource = 'D:/tools/folio-legacy-word/node_modules'
const sheetSource = 'D:/tools/folio-legacy-sheet/node_modules/@e965/xlsx'
if (existsSync(join(wordSource, 'word-extractor/package.json'))) {
  await mkdir(legacyTarget, { recursive: true })
  for (const entry of await readdir(wordSource, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.name.startsWith('.')) {
      await cp(join(wordSource, entry.name), join(legacyTarget, entry.name), { recursive: true })
    }
  }
} else {
  console.warn('Word 97–2003 解析器未安装，执行 pnpm fetch:legacy-office 可启用。')
}
if (existsSync(join(sheetSource, 'package.json'))) {
  const sheetTarget = join(legacyTarget, '@e965/xlsx')
  await mkdir(join(sheetTarget, 'dist'), { recursive: true })
  for (const name of ['package.json', 'LICENSE', 'xlsx.js', 'dist/cpexcel.js']) {
    await cp(join(sheetSource, name), join(sheetTarget, name))
  }
} else {
  console.warn('Excel 97–2003 解析器未安装，执行 pnpm fetch:legacy-office 可启用。')
}
