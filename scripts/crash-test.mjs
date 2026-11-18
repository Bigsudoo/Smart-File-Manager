/**
 * 崩溃注入（NFR-R-01 ~ 08）：执行过程中强杀子进程 50 次，然后启动恢复。
 *
 * 判定：恢复后每个原始文件必须恰好存在一份（源或目标之一），不允许丢失或双份；
 * 数据库必须能被重新打开，恢复服务必须能跑完（unknown 允许，交由用户确认）。
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDatabase } from '../src/domain/db.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { Journal } from '../src/domain/journal.ts'
import { RecoveryService } from '../src/domain/recovery.ts'

const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 50)
const FILES = 120
const here = fileURLToPath(new URL('.', import.meta.url))
const childScript = join(here, 'crash-child.mjs')

function collectNames(rootDir, names) {
  return readdir(rootDir, { withFileTypes: true }).then(async (entries) => {
    for (const entry of entries) {
      const full = join(rootDir, entry.name)
      if (entry.isDirectory()) await collectNames(full, names)
      else if (names.has(entry.name)) names.set(entry.name, names.get(entry.name) + 1)
    }
  })
}

function runOnce(root, dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', childScript, root, dbPath], {
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let out = ''
    let killed = false
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error('子进程超时（未收到 EXEC_START）'))
    }, 20_000)

    child.stdout.on('data', (chunk) => {
      out += String(chunk)
      if (!killed && out.includes('EXEC_START')) {
        killed = true
        const delay = 20 + Math.floor(Math.random() * 200)
        setTimeout(() => child.kill(), delay)
      }
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, killed, output: out })
    })
  })
}

async function main() {
  const failures = []
  let killedCount = 0
  let terminatedCount = 0
  let recoveredActions = 0
  let unknownCount = 0

  for (let iteration = 1; iteration <= ITERATIONS; iteration += 1) {
    const dir = await mkdtemp(join(tmpdir(), 'folio-crash-'))
    const root = join(dir, 'root')
    const dbPath = join(dir, 'folio.db')
    await mkdir(root, { recursive: true })
    const names = new Set()
    for (let index = 0; index < FILES; index += 1) {
      const name = `文档${index}.pdf`
      names.add(name)
      await writeFile(join(root, name), 'x'.repeat(2048))
    }

    const result = await runOnce(root, dbPath).catch(async (error) => {
      await rm(dir, { recursive: true, force: true })
      throw error
    })
    if (result.killed) killedCount += 1
    if (result.signal !== null) terminatedCount += 1

    const db = openDatabase(dbPath)
    let report = null
    try {
      const journal = new Journal(db)
      report = await new RecoveryService(new NodeFileOps(), journal).run()
    } finally {
      db.close()
    }
    recoveredActions += report.scanned
    unknownCount += report.unknown

    const counts = new Map([...names].map((name) => [name, 0]))
    await collectNames(root, counts)
    const lost = [...counts.entries()].filter(([, count]) => count === 0).map(([name]) => name)
    const duplicated = [...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name)

    if (lost.length > 0 || duplicated.length > 0) {
      failures.push({ iteration, lost, duplicated, exit: { code: result.code, signal: result.signal }, report })
      console.error(`[${iteration}] 失败：丢失 ${lost.length} · 重复 ${duplicated.length}`)
    } else if (iteration % 10 === 0 || iteration === 1) {
      console.log(
        `[${iteration}] ok · killed=${result.killed} · pending=${report.scanned} · unknown=${report.unknown}`,
      )
    }
    await rm(dir, { recursive: true, force: true })
  }

  console.log(
    JSON.stringify(
      {
        iterations: ITERATIONS,
        killedCount,
        terminatedCount,
        recoveredActions,
        unknownCount,
        failures: failures.length,
        failureSamples: failures.slice(0, 3),
      },
      null,
      2,
    ),
  )
  if (failures.length > 0) process.exitCode = 1
}

await main()
