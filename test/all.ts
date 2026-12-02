/**
 * 测试入口：单进程加载全部规格文件。
 *
 * 为什么不直接用 `node --test`：受限环境下测试运行器按文件 fork 子进程会报 EPERM。
 * 这里改为普通脚本内联加载，node:test 在同一进程内执行并汇总结果，
 * 断言与隔离语义不变（每个 spec 自己管理临时目录与数据库）。
 */

import './paths.spec.ts'
import './policy.spec.ts'
import './journal.spec.ts'
import './db.spec.ts'
import './service.spec.ts'
import './task-state.spec.ts'
import './scan-control.spec.ts'
import './executor.spec.ts'
import './file-ops.spec.ts'
import './retry.spec.ts'
import './split.spec.ts'
import './log-retention.spec.ts'
import './recovery.spec.ts'
import './revert.spec.ts'
import './conflicts.spec.ts'
import './health.spec.ts'
import './classify.spec.ts'
import './ambiguity.spec.ts'
import './classification-tree.spec.ts'
import './settings.spec.ts'
import './pagination.spec.ts'
import './read-apis.spec.ts'
import './records.spec.ts'
import './search.spec.ts'
import './model.spec.ts'
import './model-supervisor.spec.ts'
import './model-http.spec.ts'
import './model-discovery.spec.ts'
import './worker.spec.ts'
import './content.spec.ts'
import './duplicates.spec.ts'
import './export.spec.ts'
import './ipc-dispatch.spec.ts'
import './channels.spec.ts'
import './contract.spec.ts'
import './integrity.spec.ts'
