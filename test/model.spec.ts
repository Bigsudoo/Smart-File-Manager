/**
 * 云端模型 Provider（ADR-004）。
 *
 * 覆盖：
 * - 默认 rules、不联网；
 * - 云端暂停，历史配置回退本地规则且零请求（BR-08）；
 * - Key 加密落库、只返回掩码，数据库里不出现明文；
 * - 测试连接只发 ping；发送预览只含文件名/相对路径/片段；
 * - 扫描时的模型增强与失败降级（E06）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { CATEGORY_TOPICS, isConcreteTopic } from '../src/domain/category-topics.ts'
import { DomainError } from '../src/domain/errors.ts'
import { ModelRequestError, OpenAIClient, parseSuggestions } from '../src/domain/model.ts'
import type { ModelFilePayload, ModelSuggestion, SecretStore } from '../src/domain/model.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

const fakeSecrets: SecretStore = {
  available: () => true,
  encrypt: (plain) => `enc:${plain}`,
  decrypt: (cipher) => cipher.replace(/^enc:/, ''),
}

const unavailableSecrets: SecretStore = {
  available: () => false,
  encrypt: () => {
    throw new Error('不可用')
  },
  decrypt: () => {
    throw new Error('不可用')
  },
}

interface FakeState {
  configs: Array<{ baseUrl: string; model: string; apiKey: string }>
  ok: boolean
  throwOnClassify: boolean
}

interface FakeProvider {
  test(): Promise<{ ok: boolean; latencyMs: number; error: string | null }>
  listModels(): Promise<string[]>
  classify(files: ModelFilePayload[]): Promise<ModelSuggestion[]>
}

function fakeProvider(): { state: FakeState; create: (config: { baseUrl: string; model: string; apiKey: string }) => FakeProvider } {
  const state: FakeState = { configs: [], ok: true, throwOnClassify: false }
  const provider: FakeProvider = {
    test: async () => ({ ok: state.ok, latencyMs: 7, error: state.ok ? null : 'HTTP 401' }),
    listModels: async () => ['demo-model'],
    classify: async (files) => {
      if (state.throwOnClassify) throw new ModelRequestError('网络不可达', 'network')
      return files.map(() => ({
        subdir: '课件',
        topic: '课件',
        keywords: ['模型'],
        confidenceTier: 'high' as const,
        reason: '模型判断为课件',
      }))
    },
  }
  return {
    state,
    create: (config) => {
      state.configs.push(config)
      return provider
    },
  }
}

let workDir: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-model-work-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets)
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

describe('模型配置', () => {
  it('默认 rules，不返回密钥', () => {
    const config = service.getModelConfig()
    assert.equal(config.mode, 'rules')
    assert.equal(config.cloudConsent, false)
    assert.equal(config.hasKey, false)
    assert.equal(config.maskedKey, null)
  })

  it('暂停云端包含已同意的配置和 Ollama 云端模型标签（BR-08）', () => {
    for (const cloudConsent of [false, true]) {
      assert.throws(() => service.patchModelConfig({ mode: 'cloud', cloudConsent }), { code: 'E_FEATURE_DISABLED' })
    }
    assert.throws(() => service.patchModelConfig({ mode: 'local', model: 'qwen3:cloud' }), { code: 'E_FEATURE_DISABLED' })
  })

  it('历史的已授权云端配置在测试连接与扫描均不会创建客户端（BR-08）', async () => {
    const fake = fakeProvider()
    const withModel = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets, fake.create)
    db.prepare('INSERT INTO settings (key,value) VALUES (?,?)')
      .run('model_config', JSON.stringify({ mode: 'cloud', cloudConsent: true, baseUrl: 'https://api.test/v1', model: 'm1' }))
    withModel.setModelKey('sk-test-123456')
    const root = await makeTempDir('folio-legacy-cloud-')
    try {
      await touch(root, '附件.txt', '无分类线索')
      await assert.rejects(withModel.testModel(), { code: 'E_FEATURE_DISABLED' })
      const task = await withModel.createTask({ rangeRoots: [root] })
      assert.equal((await scanAndWait(withModel, task.id)).status, 'completed')
      assert.equal(withModel.getModelConfig().mode, 'rules')
      assert.equal(fake.state.configs.length, 0)
    } finally {
      await cleanup(root)
    }
  })

  it('本地模型模式不需要云端同意，且只接受本机地址', () => {
    assert.throws(
      () => service.patchModelConfig({ mode: 'local', baseUrl: 'https://api.example.com/v1', model: 'm' }),
      { code: 'E_INVALID_ARGUMENT' },
    )
    const saved = service.patchModelConfig({
      mode: 'local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5:7b',
    })
    assert.equal(saved.mode, 'local')
    assert.equal(saved.baseUrl, 'http://127.0.0.1:11434/v1')
  })
})

describe('本地模型（Ollama / LM Studio，localhost）', () => {
  it('测试连接不需要 Key / cloudConsent', async () => {
    const fake = fakeProvider()
    const withModel = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets, fake.create)
    withModel.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' })
    const result = await withModel.testModel()
    assert.equal(result.ok, true)
    assert.equal(fake.state.configs[0]?.apiKey, 'local')
  })

  it('扫描时无需 Key 即可参与分类', async () => {
    const root = await makeTempDir('folio-model-local-')
    try {
      await touch(root, '随便.txt', '桌面上的三份资料需要分别核查。')
      const fake = fakeProvider()
      const withModel = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets, fake.create)
      withModel.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' })
      const task = await withModel.createTask({ rangeRoots: [root] })
      await scanAndWait(withModel, task.id)
      const proposals = withModel.listProposals(task.id).items
      assert.equal(proposals.length, 1)
      assert.ok(proposals[0]?.reason.includes('模型建议'))
    } finally {
      await cleanup(root)
    }
  })
})

describe('API Key 安全存储', () => {
  it('安全存储不可用时拒绝保存', () => {
    const guarded = new TaskService(db, fakePolicy(), undefined, undefined, unavailableSecrets)
    assert.throws(() => guarded.setModelKey('sk-123456789'), { code: 'E_FEATURE_DISABLED' })
  })

  it('只返回掩码，数据库里是密文', () => {
    const result = service.setModelKey('sk-abcdef123456')
    assert.equal(result.maskedKey, '••••3456')
    assert.equal(service.getModelConfig().hasKey, true)
    assert.equal(service.getModelConfig().maskedKey, '••••3456')

    const row = db.prepare("SELECT value FROM settings WHERE key = 'model_api_key'").get() as { value: string }
    assert.notEqual(row.value, 'sk-abcdef123456')
    assert.ok(row.value.startsWith('enc:'))

    service.clearModelKey()
    assert.equal(service.getModelConfig().hasKey, false)
  })
})

describe('测试连接与发送预览', () => {
  it('默认规则模式下测试连接会明确提示未启用模型', async () => {
    await assert.rejects(service.testModel(), (error: unknown) => {
      return error instanceof DomainError && error.code === 'E_FEATURE_DISABLED'
    })
  })

  it('测试连接使用当前配置与解密后的 Key', async () => {
    const fake = fakeProvider()
    const withModel = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets, fake.create)
    withModel.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm1' })
    withModel.setModelKey('sk-test-123456')
    const result = await withModel.testModel()
    assert.equal(result.ok, true)
    assert.equal(fake.state.configs[0]?.apiKey, 'sk-test-123456')
    assert.equal(fake.state.configs[0]?.baseUrl, 'http://127.0.0.1:11434/v1')
  })

  it('发送预览只包含文件名、相对路径、类型与片段', async () => {
    assert.deepEqual(service.previewModelPayload().items, [])

    const root = await makeTempDir('folio-model-preview-')
    try {
      await touch(root, '附件.md', '内容')
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const preview = service.previewModelPayload(task.id)
      assert.equal(preview.items.length, 1)
      assert.equal(preview.items[0]?.fileName, '附件.md')
      assert.ok(!preview.items[0]?.relPath.includes(root), '相对路径不能泄漏绝对路径')
      assert.match(preview.items[0]?.snippet ?? '', /内容/, '正文片段会随发送预览展示（BR-08）')
      assert.match(preview.note, /片段/)
    } finally {
      await cleanup(root)
    }
  })
})

describe('扫描时的模型增强与降级（E06）', () => {
  it('启用本机模型后建议来自模型；模型失败时回退规则分类', async () => {
    const root = await makeTempDir('folio-model-root-')
    try {
      await touch(root, '随便一个文件.txt', '先核对资料，再交接。')
      await touch(root, '另一个.txt', '先清点资料，再登记。')

      const fake = fakeProvider()
      const withModel = new TaskService(db, fakePolicy(), undefined, undefined, fakeSecrets, fake.create)
      withModel.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm1' })
      withModel.setModelKey('sk-test-123456')

      const task = await withModel.createTask({ rangeRoots: [root] })
      await scanAndWait(withModel, task.id)
      const proposals = withModel.listProposals(task.id).items
      assert.equal(proposals.length, 2)
      assert.ok(proposals.every((proposal) => proposal.targetPath.includes('课件')))
      assert.ok(proposals.every((proposal) => proposal.reason.includes('模型建议')))

      // 换一个未被缓存的目录再触发失败：缓存命中不会发请求，不能用来验证 E06。
      fake.state.throwOnClassify = true
      const failRoot = await makeTempDir('folio-model-fail-')
      try {
        await touch(failRoot, '失败样本一.txt', '等待下一次核对。')
        await touch(failRoot, '失败样本二.txt', '可以先登记数量。')
        const task2 = await withModel.createTask({ rangeRoots: [failRoot] })
        await scanAndWait(withModel, task2.id)
        const fallback = withModel.listProposals(task2.id).items
        assert.equal(fallback.length, 2)
        assert.ok(fallback.every((proposal) => !proposal.reason.includes('模型建议')))
      } finally {
        await cleanup(failRoot)
      }
    } finally {
      await cleanup(root)
    }
  })
})

describe('模型输出校验（BR-07）', () => {
  it('读取精简编号响应，保留分类和依据', () => {
    const [suggestion] = parseSuggestions('{"items":[{"i":2,"c":"考试资料","t":"medium","r":"期末试卷"}]}')
    assert.equal(suggestion?.fileIndex, 2)
    assert.equal(suggestion?.subdir, '考试资料')
    assert.equal(suggestion?.topic, '考试资料')
    assert.throws(() => parseSuggestions('{"items":[[0,"考试资料","medium","期末试卷"]]}'), ModelRequestError)
  })

  it('读取并校验精简编号响应的证据关键词', () => {
    const [suggestion] = parseSuggestions('{"items":[{"i":1,"c":"发布步骤","t":"high","r":"描述发布流程","k":["灰度切换","回滚验证"]}]}')
    assert.deepEqual(suggestion?.keywords, ['灰度切换', '回滚验证'])
    assert.throws(() => parseSuggestions('{"items":[{"i":1,"c":"发布步骤","t":"high","r":"描述发布流程","k":[1]}]}'), ModelRequestError)
  })

  it('接受新类别名并拒绝路径、设备名和多级目录', () => {
    const reply = (subdir: string) => JSON.stringify({ items: [{ subdir, confidenceTier: 'high' }] })
    assert.equal(parseSuggestions(reply('  公示与通知  '))[0]?.subdir, '公示与通知')
    for (const subdir of ['ＣＯＮ', 'COM¹', 'C:\\资料', '一级/二级', '.git', '报告.']) {
      assert.throws(() => parseSuggestions(reply(subdir)), ModelRequestError)
    }
    assert.throws(() => parseSuggestions('null'), ModelRequestError)
  })

  it('非法 JSON 与越界目录都被拒绝', () => {
    assert.throws(() => parseSuggestions('不是 JSON'), ModelRequestError)
    assert.throws(
      () => parseSuggestions(JSON.stringify({ items: [{ subdir: '../escape', confidenceTier: 'high' }] })),
      ModelRequestError,
    )
    assert.throws(
      () => parseSuggestions(JSON.stringify({ items: [{ subdir: '课件', confidenceTier: 'very-high' }] })),
      ModelRequestError,
    )
  })

  it('合法输出带代码围栏也能解析', () => {
    const parsed = parseSuggestions(
      '```json\n{"items":[{"subdir":"课件","topic":"课件","keywords":["ppt"],"confidenceTier":"medium","reason":"含 ppt"}]}\n```',
    )
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0]?.subdir, '课件')
  })

  it('读取简洁引文与可选风险提示，并可只隔离非法条目', () => {
    const [suggestion] = parseSuggestions(JSON.stringify({
      items: [['1', '巡检服务', '双方约定按周巡检', 'conflict:双方约定']],
    }))
    assert.equal(suggestion?.purposeQuote, '双方约定按周巡检')
    assert.deepEqual(suggestion?.reviewTrigger, { kind: 'conflict', quote: '双方约定' })
    const lenient = parseSuggestions(JSON.stringify({
      items: [['1', '笔记', '一段真实原文'], ['0', '笔记', '一段真实原文']],
    }), { lenient: true })
    assert.equal(lenient.length, 1)
    assert.throws(() => parseSuggestions(JSON.stringify({
      items: [['1', '笔记', '一段真实原文'], ['0', '笔记', '一段真实原文']],
    })), ModelRequestError)
  })

  it('接受顶层数组形状（本机模型常见输出），并保留 fileName', () => {
    const parsed = parseSuggestions(
      JSON.stringify([
        { fileName: '编译原理-第2讲.pdf', subdir: '课件', topic: '课件', keywords: ['讲'], confidenceTier: 'high', reason: '讲座' },
      ]),
    )
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0]?.fileName, '编译原理-第2讲.pdf')
    assert.equal(parsed[0]?.subdir, '课件')
  })

  it('顶层数组里出现非法条目仍然整体拒绝（BR-07 不放宽）', () => {
    assert.throws(
      () => parseSuggestions(JSON.stringify([{ fileName: 'a.pdf', subdir: '../escape', confidenceTier: 'high' }])),
      ModelRequestError,
    )
  })
})

describe('本机模型归纳上级主题', () => {
  const categories = [{ subdir: '水费账单', count: 2 }, { subdir: '电费账单', count: 3 }]
  const config = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'demo-model', apiKey: 'local' }

  it('小类约束为具体名词，具体大类均不匹配时要求使用其他资料', async () => {
    const client = new OpenAIClient(config, async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      const schema = body.response_format.json_schema
      let reply: object
      if (schema.name === 'classification') {
        assert.deepEqual(schema.schema.properties.items.items,
          { type: 'array', minItems: 3, maxItems: 4, items: { type: 'string', maxLength: 120 } })
        const prompt: string = body.messages[1].content
        assert.match(prompt, /conflict:引文|template:引文/)
        assert.match(prompt, /近义和上下位关系/)
        assert.match(prompt, /禁止创造目录/)
        assert.doesNotMatch(prompt, /周末\.txt|错误目录|钥匙签收|工作记录|XX相关/)
        assert.match(prompt, /按拍摄日期收藏生活照片/)
        assert.match(prompt, /家庭与生活：家庭相册/)
        reply = { items: [['1', '家庭相册#影像相册', '按拍摄日期收藏生活照片']] }
      } else {
        const prompt: string = body.messages[0].content
        for (const category of CATEGORY_TOPICS.filter(isConcreteTopic)) assert.ok(prompt.includes(`${category}：用于`))
        assert.match(prompt, /都不匹配时.*必须填「其他资料」/)
        assert.match(body.messages[1].content, /逐个用途独立匹配定义/)
        reply = { groups: [{ name: '其他资料', leaves: ['影像相册'] }] }
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] })
    })
    const [suggestion] = await client.classify([{
      fileName: '周末.txt', relPath: '错误目录/周末.txt', bodyOnly: true, fileType: 'document', snippet: '按拍摄日期收藏生活照片。',
    }], undefined, ['钥匙签收', '工作记录', 'XX相关'])
    assert.equal(suggestion?.subdir, '家庭相册')
    assert.equal(suggestion?.reason, '实际用途：影像相册')
    assert.equal(suggestion?.purposeQuote, '按拍摄日期收藏生活照片')
    assert.throws(() => parseSuggestions('{"items":[["0","影像相册","按拍摄日期收藏生活照片"]]}'), ModelRequestError)
    assert.throws(() => parseSuggestions('{"items":[["1","影像相册",123]]}'), ModelRequestError)
    assert.deepEqual(await client.groupCategories([{ subdir: '影像相册', count: 1 }], []), [
      { categoryIndex: 1, topic: '其他资料', subdir: '影像相册' },
    ])
  })

  it('只发送类别摘要，约束编号范围，并按编号关联分组建议', async () => {
    const client = new OpenAIClient(config, async (url, init) => {
      assert.equal(url, `${config.baseUrl}/chat/completions`)
      assert.equal(init?.redirect, 'error')
      const body = JSON.parse(String(init?.body))
      assert.equal(body.response_format.json_schema.name, 'category_grouping')
      const { groups } = body.response_format.json_schema.schema.properties
      assert.equal(groups.minItems, 1)
      assert.equal(groups.maxItems, 2)
      assert.deepEqual(groups.items.properties.name.enum, CATEGORY_TOPICS)
      assert.match(body.messages[0].content, /严禁自创/)
      assert.deepEqual(groups.items.properties.leaves.items.enum, ['水费账单', '电费账单'])
      assert.deepEqual(JSON.parse(body.messages[1].content.split('\n').at(-1)), {
        knownTopics: ['文书档案'],
        categories: [{ name: '水费账单', count: 2 }, { name: '电费账单', count: 3 }],
      })
      const groupsReply = [{ name: '文书档案', leaves: ['电费账单', '水费账单'] }]
      return Response.json({ choices: [{ message: { content: JSON.stringify({ groups: groupsReply }) } }] })
    })
    assert.deepEqual(await client.groupCategories(categories, ['学习资料', '文书档案']), [
      { categoryIndex: 2, topic: '文书档案', subdir: '电费账单' },
      { categoryIndex: 1, topic: '文书档案', subdir: '水费账单' },
    ])
  })

  it('拒绝全部未知的用途以及非法的归纳结构', async () => {
    const valid = { name: '文书档案', leaves: ['水费账单', '电费账单'] }
    for (const groups of [
      [{ ...valid, leaves: ['未知类别', '陌生名称'] }],
      [{ ...valid, leaves: ['家用／电费账单'] }],
      [{ ...valid, path: '文书档案/电费账单' }],
      [{ ...valid, name: 'C:\\外部' }],
      Array.from({ length: CATEGORY_TOPICS.length + 1 }, () => valid),
    ]) {
      const response = { choices: [{ message: { content: JSON.stringify({ groups }) } }] }
      const client = new OpenAIClient(config, async () => Response.json(response))
      await assert.rejects(client.groupCategories(categories, []), { kind: 'output' })
    }
  })

  function groupingClient(groups: Array<{ name: string; leaves: string[] }>): OpenAIClient {
    return new OpenAIClient(config, async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ groups }) } }],
    }))
  }

  for (const [example, name] of [
    ['原名', '加工合同'], ['首尾空格', ' 加工合同  '], ['规范别名', '合同'],
  ]) {
    it(`按${example}匹配加工合同并返回原始输入`, async () => {
      const client = groupingClient([{ name: '文书档案', leaves: [name!] }])
      assert.deepEqual(await client.groupCategories([{ subdir: '加工合同', count: 1 }], []), [
        { categoryIndex: 1, topic: '文书档案', subdir: '加工合同' },
      ])
    })
  }

  it('按 NFKC 和大小写匹配全角拉丁字符，返回原始输入', async () => {
    const client = groupingClient([{ name: '文书档案', leaves: [' ｐｄｆ合同　'] }])
    assert.deepEqual(await client.groupCategories([{ subdir: 'PDF合同', count: 1 }], []), [
      { categoryIndex: 1, topic: '文书档案', subdir: 'PDF合同' },
    ])
  })

  it('只跳过陌生和重复用途，保留两个有效用途', async () => {
    const client = groupingClient([{ name: '文书档案', leaves: ['水费账单', '陌生用途', '水费账单', '电费账单'] }])
    assert.deepEqual(await client.groupCategories([...categories, { subdir: '燃气账单', count: 1 }], []), [
      { categoryIndex: 1, topic: '文书档案', subdir: '水费账单' },
      { categoryIndex: 2, topic: '文书档案', subdir: '电费账单' },
    ])
  })

  it('原名优先于别名，多个别名仍有歧义时跳过', async () => {
    const client = groupingClient([
      { name: '申请与证明', leaves: ['合同'] },
      { name: '文书档案', leaves: ['加工合同'] },
    ])
    const inputs = ['加工合同', '合同协议', '借用协议'].map((subdir) => ({ subdir, count: 1 }))
    assert.deepEqual(await client.groupCategories(inputs, []), [
      { categoryIndex: 1, topic: '文书档案', subdir: '加工合同' },
    ])
    assert.deepEqual(await client.groupCategories(inputs.slice(0, 2), []), [
      { categoryIndex: 2, topic: '申请与证明', subdir: '合同协议' },
      { categoryIndex: 1, topic: '文书档案', subdir: '加工合同' },
    ])
  })

  it('白名单外主题被拦截并告警，未归类保留为独立主题', async (context) => {
    const warn = context.mock.method(console, 'warn', () => {})
    const groups = [{ name: '其他类别', leaves: ['水费账单'] }, { name: '未归类', leaves: ['电费账单'] }]
    const client = new OpenAIClient(config, async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ groups }) } }],
    }))
    assert.deepEqual(await client.groupCategories(categories, []), [
      { categoryIndex: 1, topic: '其他资料', subdir: '水费账单' },
      { categoryIndex: 2, topic: '未归类', subdir: '电费账单' },
    ])
    assert.equal(warn.mock.callCount(), 1)
  })

  it('同一批允许使用白名单中的全部大类，避免合并无关用途', async () => {
    const summaries = CATEGORY_TOPICS.map((_, index) => ({ subdir: '用途' + index, count: 1 }))
    const groups = CATEGORY_TOPICS.map((name, index) => ({ name, leaves: [summaries[index]!.subdir] }))
    const client = new OpenAIClient(config, async () => Response.json({
      choices: [{ message: { content: JSON.stringify({ groups }) } }],
    }))
    assert.deepEqual((await client.groupCategories(summaries, [])).map(({ topic }) => topic), CATEGORY_TOPICS)
  })

  it('远程端点和云端模型不会发起主题归纳请求', async () => {
    for (const configPatch of [{ baseUrl: 'https://example.test/v1' }, { model: 'qwen3:cloud' }]) {
      const client = new OpenAIClient({ ...config, ...configPatch }, async () => assert.fail('不可发送请求'))
      await assert.rejects(client.groupCategories(categories, []), { kind: 'config' })
    }
  })
})

it('FR-06：解析大类和表外具体用途，保留引文', () => {
  const [suggestion] = parseSuggestions('{"items":[["1","教学相关#班级调座","调整各班座位"]]}')
  assert.equal(suggestion?.topic, '教学相关')
  assert.equal(suggestion?.subdir, '班级调座')
  assert.equal(suggestion?.purposeQuote, '调整各班座位')
})

it('FR-06：每个业务大类最多九个常规小类，表外用途共用其他资料', async () => {
  const { CATEGORY_TOPICS, LEAF_TOPICS, isConcreteTopic, chooseCategoryDirectory } =
    await import('../src/domain/category-topics.ts')
  for (const topic of CATEGORY_TOPICS.filter(isConcreteTopic)) {
    const leaves = [...LEAF_TOPICS].filter(([, parent]) => parent === topic)
    assert.ok(leaves.length > 0 && leaves.length <= 9)
    const dirs = new Set<string | undefined>()
    for (const leaf of [...leaves.map(([name]) => name), '表外用途甲', '表外用途乙']) {
      dirs.add(await chooseCategoryDirectory('root', topic, leaf, async () => true))
    }
    assert.equal(dirs.size, leaves.length + 1)
    assert.ok([...dirs].some(dir => dir?.endsWith('其他资料')))
  }
})
