/** 构建后处理：把 worker 脚本复制到 dist/worker（tsc 只编译 .ts）。 */

import { cp, mkdir } from 'node:fs/promises'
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
