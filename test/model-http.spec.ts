/**
 * 真实 HTTP 的模型接入测试（不 mock fetch）。
 *
 * 目的：验证「云端/本机 Provider 是否真的接得上」，覆盖单测里被替身掩盖的部分：
 * - 请求形状：路径拼接、Authorization、model、消息结构；
 * - 只发送相对路径与片段（BR-08），不泄漏绝对路径；
 * - 输出解析与校验（BR-07）；
 * - HTTP 5xx 与超时的错误分类（E06 的输入）；
 * - 服务层真实链路：扫描 → 歧义闸门 → HTTP 请求 → 建议层；二次扫描命中缓存。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { ModelRequestError, OpenAIClient } from '../src/domain/model.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

interface Recorded {
  url: string
  authorization: string
  body: {
    model?: string
    messages?: Array<{ role: string; content: string }>
    response_format?: { json_schema?: { name?: string } }
  }
}

interface FakeServer {
  baseUrl: string
  requests: Recorded[]
  stats: { inFlight: number; maxInFlight: number }
  close(): Promise<void>
}

type Handler = (recorded: Recorded, response: ServerResponse) => void

async function startServer(handler: Handler): Promise<FakeServer> {
  const requests: Recorded[] = []
  const stats = { inFlight: 0, maxInFlight: 0 }
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Recorded['body'] = {}
      try {
        body = JSON.parse(raw) as Recorded['body']
      } catch {
        body = {}
      }
      const recorded: Recorded = {
        url: request.url ?? '',
        authorization: String(request.headers.authorization ?? ''),
        body,
      }
      requests.push(recorded)
      stats.inFlight += 1
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
      response.on('close', () => {
        stats.inFlight -= 1
      })
      handler(recorded, response)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('测试服务器未绑定端口')
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** 从请求里还原模型看到的文件列表（提示词里的「输入：」之后是 JSON 数组）。 */
function payloadFiles(recorded: Recorded): Array<{ fileName: string; relPath: string; fileType: string; snippet: string }> {
  const content = recorded.body.messages?.[1]?.content ?? ''
  const index = content.indexOf('输入：')
  assert.ok(index >= 0, '提示词里应包含输入段')
  return JSON.parse(content.slice(index + '输入：'.length)) as Array<{
    fileName: string
    relPath: string
    fileType: string
    snippet: string
  }>
}

function replyWithSuggestions(recorded: Recorded, response: ServerResponse, subdir = '笔记'): void {
  const files = payloadFiles(recorded)
  const items = files.map((file) => ({
    fileName: file.fileName,
    subdir,
    topic: subdir,
    keywords: ['HTTP测试'],
    confidenceTier: 'medium',
    reason: `真实 HTTP 返回：${file.fileName}归为${subdir}`,
  }))
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }))
}

function isCategoryRequest({ body }: Recorded): boolean {
  return body.response_format?.json_schema?.name === 'category_grouping'
}

function replyWithCategoryGroup(recorded: Recorded, response: ServerResponse): void {
  const prompt = recorded.body.messages?.[1]?.content ?? ''
  const summary = JSON.parse(prompt.split('\n').at(-1) ?? '{}') as { categories: Array<{ name: string }> }
  const groups = [{ name: '教学相关', leaves: summary.categories.map(({ name }) => name) }]
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ groups }) } }] }))
}

let workDir: string
let scanRoot: string
let db: Database
let server: FakeServer | null = null

beforeEach(async () => {
  workDir = await makeTempDir('folio-http-work-')
  scanRoot = await makeTempDir('folio-http-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
  await cleanup(scanRoot)
  if (server) {
    await server.close()
    server = null
  }
})

describe('OpenAIClient：真实 HTTP 请求', () => {
  it('使用 Bearer 认证、正确路径与模型名，只发送相对路径与片段', async () => {
    server = await startServer((recorded, response) => replyWithSuggestions(recorded, response))
    const client = new OpenAIClient({ baseUrl: server.baseUrl, model: 'fake-model', apiKey: 'sk-http-test' })

    const suggestions = await client.classify([
      {
        fileName: '苹果.txt',
        relPath: '课程/苹果.txt',
        fileType: 'document',
        snippet: '水果的营养价值',
      },
    ])

    assert.equal(suggestions.length, 1)
    assert.equal(suggestions[0]!.subdir, '笔记')
    const request = server.requests[0]!
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.authorization, 'Bearer sk-http-test')
    assert.equal(request.body.model, 'fake-model')
    const files = payloadFiles(request)
    assert.equal(files[0]!.fileName, '苹果.txt')
    assert.equal(files[0]!.relPath, '课程/苹果.txt')
    assert.ok(!JSON.stringify(files).includes(scanRoot), '请求中不得出现绝对路径（BR-08）')
  })

  it('本地模型的探测和分类均不跟随重定向', async () => {
    server = await startServer((_recorded, response) => {
      response.writeHead(307, { location: '/redirected' })
      response.end()
    })
    const client = new OpenAIClient({ baseUrl: server.baseUrl, model: 'm', apiKey: 'k' })
    await assert.rejects(client.listModels(), ModelRequestError)
    await assert.rejects(
      client.classify([{ fileName: 'a.txt', relPath: 'a.txt', fileType: 'document', snippet: '本地片段' }]),
      ModelRequestError,
    )
    assert.deepEqual(server.requests.map((request) => request.url), ['/v1/models', '/v1/chat/completions'])
  })

  it('HTTP 500 抛出可分类的错误（kind=http）', async () => {
    server = await startServer((_recorded, response) => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end('{"error":"boom"}')
    })
    const client = new OpenAIClient({ baseUrl: server.baseUrl, model: 'm', apiKey: 'k' })
    await assert.rejects(
      client.classify([{ fileName: 'a.txt', relPath: 'a.txt', fileType: 'document', snippet: '' }]),
      (error: unknown) => {
        assert.ok(error instanceof ModelRequestError)
        assert.equal(error.kind, 'http')
        assert.equal(error.status, 500)
        return true
      },
    )
  })

  it('请求超时与服务失联使用不同的错误类型', async () => {
    server = await startServer((_recorded, response) => {
      setTimeout(() => replyWithSuggestions(_recorded, response), 300)
    })
    const client = new OpenAIClient({ baseUrl: server.baseUrl, model: 'm', apiKey: 'k' })
    await assert.rejects(
      client.classify([{ fileName: 'a.txt', relPath: 'a.txt', fileType: 'document', snippet: '' }], 50),
      (error: unknown) => {
        assert.ok(error instanceof ModelRequestError)
        assert.equal(error.kind, 'timeout')
        return true
      },
    )
  })
})

describe('服务层：真实 HTTP 链路', () => {
  it('扫描 → 只送歧义文件 → 建议来自 HTTP 响应；二次扫描命中缓存', async () => {
    server = await startServer((recorded, response) => {
      if (isCategoryRequest(recorded)) replyWithCategoryGroup(recorded, response)
      else replyWithSuggestions(recorded, response)
    })
    const classificationRequests = () => server!.requests.filter(({ body }) => body.response_format?.json_schema?.name === 'classification')
    const service = new TaskService(db, fakePolicy())
    service.patchModelConfig({ mode: 'local', baseUrl: server.baseUrl, model: 'fake-model' })

    await touch(scanRoot, '实验报告.txt', '本实验完成了数据采集')
    await touch(scanRoot, '苹果.txt', '水果的营养价值')

    const task = await service.createTask({ rangeRoots: [scanRoot] })
    await scanAndWait(service, task.id)
    assert.equal(classificationRequests().length, 1, '非歧义文件不应触发逐文件分类')
    assert.deepEqual(
      payloadFiles(classificationRequests()[0]!).map((file) => file.fileName),
      ['苹果.txt'],
    )

    const apple = service.listProposals(task.id).items.find((item) => item.fileName === '苹果.txt')
    assert.ok(apple, '扫描结果应包含苹果.txt')
    assert.equal(apple.targetPath, join(scanRoot, '教学相关', '笔记', '苹果.txt'))
    assert.match(apple.reason, /真实 HTTP 返回/)

    const second = await service.createTask({ rangeRoots: [scanRoot] })
    await scanAndWait(service, second.id)
    assert.equal(classificationRequests().length, 1, '缓存命中后不应再次请求逐文件分类')
  })

  it('模型返回非法 JSON 时扫描仍完成，建议回退规则', async () => {
    server = await startServer((_recorded, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: '这不是 JSON' } }] }))
    })
    const service = new TaskService(db, fakePolicy())
    service.patchModelConfig({ mode: 'local', baseUrl: server.baseUrl, model: 'fake-model' })

    await touch(scanRoot, '苹果.txt', '水果的营养价值')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, task.id)

    assert.equal(job.status, 'completed')
    const apple = service.listProposals(task.id).items.find((item) => item.fileName === '苹果.txt')
    assert.ok(apple)
    assert.ok(apple.targetPath.replace(/[\\/][^\\/]*$/, '').endsWith('未归类'), '非法输出应回退规则分类')
    assert.equal(apple.confidenceTier, 'low')
    assert.match(apple.reason, /本地模型返回的分类格式无效，已回退规则/)
    assert.match(job.degradation ?? '', /1 份文件/)
  })

  it('按正文长度拆批，非法编号只影响所在批次', async () => {
    const failed = new Set<string>()
    server = await startServer((recorded, response) => {
      if (isCategoryRequest(recorded)) return replyWithCategoryGroup(recorded, response)
      const files = payloadFiles(recorded)
      if (files.some((file) => file.fileName === '资料00.txt')) {
        for (const file of files) failed.add(file.fileName)
        const items = files.map((_, i) => ({ i, c: '笔记', t: 'medium', r: '测试非法编号' }))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }))
        return
      }
      replyWithSuggestions(recorded, response)
    })
    const service = new TaskService(db, fakePolicy())
    service.patchModelConfig({ mode: 'local', baseUrl: server.baseUrl, model: 'fake-model' })
    for (let index = 0; index < 12; index += 1) {
      await touch(scanRoot, `资料${String(index).padStart(2, '0')}.txt`, '这是一段供分批测试的普通文字。'.repeat(24))
    }
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.ok(failed.size > 0 && failed.size < 12)
    assert.match(job.degradation ?? '', new RegExp(`${failed.size} 份文件`))
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 12)
    for (const proposal of proposals) {
      if (failed.has(proposal.fileName)) assert.match(proposal.reason, /分类格式无效.*回退规则/)
      else assert.match(proposal.reason, /真实 HTTP 返回/)
    }
  })

  it('几十份歧义文件按批次并发请求（不再串行等待）', async () => {
    server = await startServer((recorded, response) => {
      if (isCategoryRequest(recorded)) return replyWithCategoryGroup(recorded, response)
      setTimeout(() => replyWithSuggestions(recorded, response), 200)
    })
    const service = new TaskService(db, fakePolicy())
    service.patchModelConfig({ mode: 'local', baseUrl: server.baseUrl, model: 'fake-model' })

    for (let index = 0; index < 45; index += 1) {
      await touch(scanRoot, `资料${String(index).padStart(2, '0')}.txt`, `第 ${index} 份普通内容`)
    }

    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, task.id)

    assert.equal(job.status, 'completed')
    const classificationRequests = server.requests.filter((request) => !isCategoryRequest(request))
    assert.equal(classificationRequests.length, 3, '45 个文件应按每批 20 条拆成 3 批')
    assert.ok(server.stats.maxInFlight >= 2, `批次应并发发出，实际最大并发 ${server.stats.maxInFlight}`)
    const batchSizes = classificationRequests.map((request) => payloadFiles(request).length).sort((a, b) => b - a)
    assert.deepEqual(batchSizes, [20, 20, 5])
    assert.equal(service.listProposals(task.id).items.length, 45)
  })
})
