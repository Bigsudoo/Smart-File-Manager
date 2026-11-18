/**
 * 崩溃注入子进程：创建任务 → 扫描 → 确认 → 执行。
 * 打印 EXEC_START 后父进程会在随机时刻强杀，用于验证 Journal 恢复（NFR-R）。
 */

import { openDatabase } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { fakePolicy } from '../test/helpers.ts'

const [root, dbPath] = process.argv.slice(2)
if (!root || !dbPath) {
  console.error('usage: crash-child.mjs <root> <dbPath>')
  process.exit(2)
}

const db = openDatabase(dbPath)
const service = new TaskService(db, fakePolicy())
const task = await service.createTask({ rangeRoots: [root], includeTypes: ['document'] })
await service.startScan(task.id)
for (;;) {
  const job = service.getScanJob(task.id)
  if (job.status !== 'running' && job.status !== 'paused') break
  await new Promise((resolve) => setTimeout(resolve, 20))
}
const proposals = service.listProposals(task.id, { limit: 10000 }).items
service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map((item) => item.id) }])
process.stdout.write('EXEC_START\n')
await service.execute(task.id, { limit: 10000 })
process.stdout.write('EXEC_DONE\n')
db.close()
