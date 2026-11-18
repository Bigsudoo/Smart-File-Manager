/**
 * 性能基线（NFR-P）。在临时目录中跑真实服务：扫描 1000 文件、执行 1000 文件、撤销、哈希吞吐。
 * 结果用于 docs/engineering/性能基线.md；不是单元测试，不进入 pnpm test。
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../src/domain/db.ts'
import { NodeFileOps } from '../src/domain/file-ops.ts'
import { TaskService } from '../src/domain/service.ts'
import { fakePolicy } from '../test/helpers.ts'

const FILES = Number(process.env.BENCH_FILES ?? 1000)
const HASH_FILES = 40
const HASH_SIZE = 1024 * 1024
const SKIP_EXEC = process.env.BENCH_SKIP_EXEC === '1'

function now() {
  return performance.now()
}

function fmt(ms) {
  return `${ms.toFixed(0)} ms`
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'folio-bench-'))
  const root = join(dir, 'root')
  const dbPath = join(dir, 'folio.db')
  const db = openDatabase(dbPath)
  const service = new TaskService(db, fakePolicy())

  try {
    console.log(`扫描基准：${FILES} 个文件（4 KB）`)
    await import('node:fs/promises').then(({ mkdir }) => mkdir(root, { recursive: true }))
    for (let index = 0; index < FILES; index += 1) {
      await writeFile(join(root, `文档${index}.txt`), '实验报告内容 路由配置 '.repeat(200))
    }

    const scanStart = now()
    const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
    await service.startScan(task.id)
    for (;;) {
      const job = service.getScanJob(task.id)
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const scanMs = now() - scanStart
    const job = service.getScanJob(task.id)
    console.log(`  扫描完成：${fmt(scanMs)} · ${(FILES / (scanMs / 1000)).toFixed(0)} files/s · 建议 ${job.stats.succeeded}`)

    const proposals = service.listProposals(task.id, { limit: 10000 }).items
    let execMs = 0
    let revertMs = 0
    let executed = 0
    if (!SKIP_EXEC) {
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
      const execStart = now()
      const report = await service.execute(task.id, { limit: 10000 })
      execMs = now() - execStart
      executed = report.counts.success
      console.log(`  执行完成：${fmt(execMs)} · 成功 ${report.counts.success} · 失败 ${report.counts.failed}`)

      const revertStart = now()
      const revert = await service.revert(task.id, { executionId: report.executionId, mode: 'all' })
      revertMs = now() - revertStart
      console.log(`  撤销完成：${fmt(revertMs)} · 已还原 ${revert.items.filter((item) => item.result === 'reverted').length}`)
    } else {
      console.log(`  跳过执行/撤销（BENCH_SKIP_EXEC=1），建议 ${proposals.length} 条`)
    }

    const hashOps = new NodeFileOps()
    const hashDir = join(dir, 'hash')
    await import('node:fs/promises').then(({ mkdir }) => mkdir(hashDir, { recursive: true }))
    for (let index = 0; index < HASH_FILES; index += 1) {
      await writeFile(join(hashDir, `blob${index}.bin`), Buffer.alloc(HASH_SIZE, index % 256))
    }
    const hashStart = now()
    for (let index = 0; index < HASH_FILES; index += 1) {
      await hashOps.hashFile(join(hashDir, `blob${index}.bin`))
    }
    const hashMs = now() - hashStart
    const megabytes = (HASH_FILES * HASH_SIZE) / (1024 * 1024)
    console.log(`  哈希：${HASH_FILES} × 1 MB = ${megabytes} MB · ${fmt(hashMs)} · ${(megabytes / (hashMs / 1000)).toFixed(0)} MB/s`)

    console.log(
      JSON.stringify(
        {
          files: FILES,
          scanMs: Math.round(scanMs),
          executeMs: Math.round(execMs),
          revertMs: Math.round(revertMs),
          scanFilesPerSecond: Math.round(FILES / (scanMs / 1000)),
          hashMBps: Math.round(megabytes / (hashMs / 1000)),
          hashWorker: process.env.FOLIOMIND_HASH_WORKER === '0' ? 'disabled' : 'enabled',
          db: dbPath,
        },
        null,
        2,
      ),
    )
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
}

await main()
