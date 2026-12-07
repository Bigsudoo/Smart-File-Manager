/** 主进程服务装配：数据库 + 保护策略 + 任务服务（含 safeStorage 密钥存储）。 */

import { safeStorage } from 'electron'
import { dirname, join } from 'node:path'
import type { Database } from '../domain/db.ts'
import { openDatabase } from '../domain/db.ts'
import type { SecretStore } from '../domain/model.ts'
import { ModelSupervisor } from '../domain/model-supervisor.ts'
import { buildProtectedPolicy, type ProtectedPolicy } from '../domain/policy.ts'
import { TaskService } from '../domain/service.ts'

export interface AppContext {
  db: Database
  policy: ProtectedPolicy
  service: TaskService
}

/** Windows 下 safeStorage 走 DPAPI；不可用时明确返回 unavailable，拒绝明文落库。 */
function createSecretStore(): SecretStore {
  return {
    available: () => safeStorage.isEncryptionAvailable(),
    encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
    decrypt: (cipher) => safeStorage.decryptString(Buffer.from(cipher, 'base64')),
  }
}

export function createAppContext(dbPath: string): AppContext {
  const db = openDatabase(dbPath)
  const policy = buildProtectedPolicy()
  const service = new TaskService(db, policy, undefined, undefined, createSecretStore(), ({ baseUrl, model, apiKey }) =>
    new ModelSupervisor(() => ({ config: { baseUrl, model }, apiKey })), join(dirname(dbPath), 'scan-timing.log'),
  )
  return { db, policy, service }
}
