/** 模型调用边界，保留现有 Provider 能力与 E06 降级语义。 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { DomainError } from '../src/domain/errors.ts'
import { ModelRequestError } from '../src/domain/model.ts'
import { ModelSupervisor, modelRequestFailure, type ClassificationClient } from '../src/domain/model-supervisor.ts'

const local = () => ({ config: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen' }, apiKey: 'local' })

describe('ModelSupervisor', () => {
  it('按原签名传递五种调用的参数和结果', async () => {
    const calls: Array<[string, ...unknown[]]> = []
    const payload = [{ fileName: '材料.txt', relPath: '材料.txt', fileType: 'document', snippet: '片段' }]
    const categories = [{ subdir: '纪要', count: 2 }]
    const provider: ClassificationClient = {
      async test(...args) { calls.push(['test', ...args]); return { ok: true, latencyMs: 12, error: null } },
      async classify(...args) { calls.push(['classify', ...args]); return [] },
      async listModels(...args) { calls.push(['listModels', ...args]); return ['qwen'] },
      async embedTexts(...args) { calls.push(['embedTexts', ...args]); return [[1]] },
      async groupCategories(...args) {
        calls.push(['groupCategories', ...args])
        return [{ categoryIndex: 1, topic: '办公', subdir: '纪要' }]
      },
    }
    const supervisor = new ModelSupervisor(local, provider)

    assert.deepEqual(await supervisor.test(20), { ok: true, latencyMs: 12, error: null })
    assert.deepEqual(await supervisor.classify(payload, 30, ['纪要']), [])
    assert.deepEqual(await supervisor.listModels(40), ['qwen'])
    assert.deepEqual(await supervisor.embedTexts?.('embed', ['片段'], 50), [[1]])
    assert.deepEqual(await supervisor.groupCategories?.(categories, ['办公'], 60), [
      { categoryIndex: 1, topic: '办公', subdir: '纪要' },
    ])
    assert.deepEqual(calls, [
      ['test', 20], ['classify', payload, 30, ['纪要']], ['listModels', 40],
      ['embedTexts', 'embed', ['片段'], 50], ['groupCategories', categories, ['办公'], 60],
    ])
  })

  it('配置不可用时返回领域错误，且不调用 Provider', async () => {
    const noCall = async (): Promise<never> => assert.fail('不应调用 Provider')
    const supervisor = new ModelSupervisor(() => ({ unavailableReason: '本地模型未配置' }), {
      test: noCall, classify: noCall, listModels: noCall, embedTexts: noCall, groupCategories: noCall,
    })

    for (const run of [
      () => supervisor.test(), () => supervisor.classify([]), () => supervisor.listModels(),
      () => supervisor.embedTexts!('embed', []), () => supervisor.groupCategories!([], []),
    ]) {
      await assert.rejects(run, (error: unknown) => error instanceof DomainError &&
        error.code === 'E_MODEL_UNAVAILABLE' && error.message === '本地模型未配置')
    }
  })

  it('保留可选能力缺失与请求失败类型，连接失败使用 E_MODEL_UNAVAILABLE', async () => {
    const disconnected = new ModelRequestError('连接失败', 'network')
    const invalidOutput = new ModelRequestError('结果格式错误', 'output')
    const supervisor = new ModelSupervisor(local, {
      async test() { return { ok: false, latencyMs: 3, error: '连接失败' } },
      async classify() { throw invalidOutput },
      async listModels() { throw disconnected },
    })

    assert.equal(supervisor.embedTexts, undefined)
    assert.equal(supervisor.groupCategories, undefined)
    assert.deepEqual(await supervisor.test(), { ok: false, latencyMs: 3, error: '连接失败' })
    await assert.rejects(() => supervisor.classify([]), invalidOutput)
    await assert.rejects(() => supervisor.listModels(), (error: unknown) => error instanceof DomainError &&
      error.code === 'E_MODEL_UNAVAILABLE' && modelRequestFailure(error) === disconnected)
  })
})
