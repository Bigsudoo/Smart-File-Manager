/**
 * 本机模型探测（POST /v1/model/discover）。
 *
 * 依据 ADR-004 §1.1（local 只允许回环端点）与 BR-08（本地不经过云端）：
 * - 探测只读 `GET {baseUrl}/models`，不发送任何用户文件；
 * - 端点不可达时返回 reachable=false，不把「本机没装模型」当成异常；
 * - 非回环地址一律拒绝（防止把探测变成对外扫描）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { DomainError } from '../src/domain/errors.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService
let modelsServer: Server | null = null

async function startModelsServer(payload: unknown): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(payload))
  })
  modelsServer = server
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('测试服务器未绑定端口')
  return `http://127.0.0.1:${address.port}/v1`
}

beforeEach(async () => {
  workDir = await makeTempDir('folio-discover-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  if (modelsServer) {
    modelsServer.closeAllConnections?.()
    await new Promise<void>((resolve) => modelsServer!.close(() => resolve()))
    modelsServer = null
  }
})

describe('本机模型探测（discoverLocalModels）', () => {
  it('探测到本机服务时返回模型列表与耗时', async () => {
    const baseUrl = await startModelsServer({ data: [{ id: 'qwen2.5:7b' }, { id: 'llama3.2:3b' }] })
    const result = await service.discoverLocalModels({ baseUrls: [baseUrl] })

    assert.equal(result.candidates.length, 1)
    const candidate = result.candidates[0]!
    assert.equal(candidate.baseUrl, baseUrl)
    assert.equal(candidate.reachable, true)
    assert.deepEqual(candidate.models, ['qwen2.5:7b', 'llama3.2:3b'])
    assert.equal(candidate.error, null)
    assert.ok(candidate.latencyMs >= 0)
    assert.match(result.note, /本机/)
  })

  it('兼容 models[].name 形状（部分服务的原生列表接口）', async () => {
    const baseUrl = await startModelsServer({ models: [{ name: 'qwen2.5:7b' }] })
    const result = await service.discoverLocalModels({ baseUrls: [baseUrl] })
    assert.deepEqual(result.candidates[0]!.models, ['qwen2.5:7b'])
  })

  it('端点不可达时返回 reachable=false，不抛错', async () => {
    const result = await service.discoverLocalModels({ baseUrls: ['http://127.0.0.1:1/v1'] })
    const candidate = result.candidates[0]!
    assert.equal(candidate.reachable, false)
    assert.deepEqual(candidate.models, [])
    assert.ok(candidate.error !== null && candidate.error !== '')
    assert.match(result.note, /未发现/)
  })

  it('拒绝非回环地址（探测不能变成对外扫描）', async () => {
    await assert.rejects(
      service.discoverLocalModels({ baseUrls: ['https://api.example.com/v1'] }),
      (error: unknown) => error instanceof DomainError && error.code === 'E_INVALID_ARGUMENT',
    )
  })

  it('默认探测 11434 / 1234 / 8080，重复端点只探一次', async () => {
    const result = await service.discoverLocalModels()
    assert.deepEqual(
      result.candidates.map((candidate) => candidate.baseUrl),
      ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:1234/v1', 'http://127.0.0.1:8080/v1'],
    )

    const baseUrl = await startModelsServer({ data: [{ id: 'm' }] })
    const deduped = await service.discoverLocalModels({ baseUrls: [baseUrl, `${baseUrl}/`, `${baseUrl}//`] })
    assert.equal(deduped.candidates.length, 1)
  })
})
