/** 构建后处理：把 worker 脚本复制到 dist/worker（tsc 只编译 .ts）。 */

import { cp, mkdir } from 'node:fs/promises'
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
