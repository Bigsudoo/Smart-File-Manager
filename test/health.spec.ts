/**
 * 健康检查（GET /v1/health）：数据必须来自真实来源。
 *
 * 依据：OAS Health、BR-08（未授权不联网）、E06（模型不可用降级）。
 * 覆盖：schema 版本来自 PRAGMA user_version；模型模式/状态映射；
 *      hasKey 只返回布尔值（不泄露明文或掩码）；应用版本由调用方注入。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, readSchemaVersion, SCHEMA_VERSION, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import type { SecretStore } from '../src/domain/model.ts'
import { cleanup, fakePolicy, makeTempDir } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService

/** 假安全存储：base64 往返，只用于验证「不返回密钥内容」。 */
const fakeSecrets: SecretStore = {
  available: () => true,
  encrypt: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  decrypt: (cipher) => Buffer.from(cipher, 'base64').toString('utf8'),
}

beforeEach(async () => {
  workDir = await makeTempDir('folio-health-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets)
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('GET /v1/health：真实来源', () => {
  it('版本由调用方注入，schema 版本来自数据库', () => {
    const health = service.getHealth('9.9.9')
    assert.equal(health.version, '9.9.9')
    assert.equal(health.db.ok, true)
    assert.equal(health.db.schemaVersion, SCHEMA_VERSION)
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION)
  })

  it('默认规则模式：mode=rules、status=unavailable、hasKey=false', () => {
    const health = service.getHealth('0.1.0')
    assert.equal(health.model.mode, 'rules')
    assert.equal(health.model.status, 'unavailable')
    assert.equal(health.model.hasKey, false)
    assert.match(health.model.detail ?? '', /规则模式/)
  })

  it('本机端点：配置后 ready，但 hasKey 仍为 false（本机不需要 Key）', () => {
    service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5' })
    const health = service.getHealth('0.1.0')
    assert.equal(health.model.mode, 'local')
    assert.equal(health.model.status, 'ready')
    assert.equal(health.model.hasKey, false)
    assert.match(health.model.detail ?? '', /127\.0\.0\.1/)
  })

  it('历史云端配置以规则模式运行', () => {
    db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run('model_config', JSON.stringify({
      mode: 'cloud',
      cloudConsent: true,
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
    }))
    const health = service.getHealth('0.1.0')
    assert.equal(health.model.mode, 'rules')
    assert.equal(health.model.status, 'unavailable')
    assert.equal(health.model.hasKey, false)
    assert.match(health.model.detail ?? '', /规则模式/)
  })

  it('本机模型配置 Key 后响应中仍不含密钥内容', () => {
    service.patchModelConfig({
      mode: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b',
    })
    service.setModelKey('sk-test-1234567890')
    const health = service.getHealth('0.1.0')
    assert.equal(health.model.status, 'ready')
    assert.equal(health.model.hasKey, true)
    const serialized = JSON.stringify(health)
    assert.equal(serialized.includes('sk-test-1234567890'), false, 'health 不得返回密钥明文')
    assert.equal(serialized.includes('••••'), false, 'health 也不返回掩码')
  })
})
