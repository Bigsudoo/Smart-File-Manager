/**
 * 歧义闸门与模型结果缓存（P0）。
 *
 * 依据：ADR-005（模型只做语义）、BR-07（输出校验）、BR-08（只发相对路径）、E06（失败降级）。
 * 覆盖：
 * - 只把歧义文件交给模型（非歧义 0 请求）；
 * - 缓存命中不重复请求（键 = 模型输入摘要，含文件名/路径/片段/模型身份）；
 * - 改名后缓存失效（同内容不同文件名必须重判）；
 * - 模型失败时任务仍完成，回退规则分类。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { existsSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { ModelRequestError, type ModelFilePayload, type ModelSuggestion, type OpenAIClient } from '../src/domain/model.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let scanRoot: string
let db: Database

interface Recorder {
  calls: ModelFilePayload[][]
  factory: (config: { baseUrl: string; model: string; apiKey: string }) => Pick<OpenAIClient, 'test' | 'classify' | 'listModels'>
}

function recorder(
  handler?: (files: ModelFilePayload[]) => ModelSuggestion[] | Promise<ModelSuggestion[]>,
): Recorder {
  const calls: ModelFilePayload[][] = []
  return {
    calls,
    factory: () => ({
      async test() {
        return { ok: true, latencyMs: 1, error: null }
      },
      async listModels() {
        return ['fake-model']
      },
      async classify(files) {
        calls.push(files)
        if (handler) return handler(files)
        return files.map((file) => ({
          subdir: '笔记',
          topic: '笔记',
          keywords: ['模型'],
          confidenceTier: 'medium' as const,
          reason: `模型判断：${file.fileName}用作笔记`,
        }))
      },
    }),
  }
}

async function newService(factory: Recorder['factory']): Promise<TaskService> {
  const service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, factory)
  service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'fake-model' })
  return service
}

async function scanNewTask(service: TaskService): Promise<string> {
  const task = await service.createTask({ rangeRoots: [scanRoot] })
  const job = await scanAndWait(service, task.id)
  assert.equal(job.status, 'completed')
  return task.id
}

function proposalOf(service: TaskService, taskId: string, fileName: string) {
  const item = service.listProposals(taskId).items.find((proposal) => proposal.fileName === fileName)
  assert.ok(item, `扫描结果应包含 ${fileName}`)
  return item
}

beforeEach(async () => {
  workDir = await makeTempDir('folio-ambiguity-work-')
  scanRoot = await makeTempDir('folio-ambiguity-scan-')
  db = openDatabase(join(workDir, 'folio.db'))

  // 非歧义：两项不同的正文字段共同支持实验报告。
  await touch(scanRoot, '实验报告.txt', '实验步骤：使用量具记录四组读数。实验结果：测得 3.2 kg。')
  // 歧义：未命中任何规则
  await touch(scanRoot, '苹果.txt', '水果的营养价值')
})

afterEach(async () => {
  db.close()
  // 先删除含有目录联接的扫描目录，再删除它指向的工作目录，避免悬空联接导致清理失败。
  await cleanup(scanRoot)
  await cleanup(workDir)
})

describe('歧义闸门：只送歧义子集', () => {
  it('只有用途弱线索的文件继续请求本机模型，有效正文给中档且损坏文件仍需复核', async () => {
    const rec = recorder((files) => files.map(({ fileName }) => ({
      fileName, subdir: '课件', topic: '课件', keywords: [], confidenceTier: 'high', reason: '课件版式示例',
    })))
    await touch(scanRoot, '课堂实验任务书.txt', '填写小组成员姓名与安排')
    await touch(scanRoot, '问题讨论.pdf', '无可解析的 PDF 文字层')
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)
    const names = rec.calls.flat().map((file) => file.fileName)
    assert.ok(names.includes('课堂实验任务书.txt'))
    const taskBook = proposalOf(service, taskId, '课堂实验任务书.txt')
    assert.equal(taskBook.confidenceTier, 'medium')
    assert.equal(taskBook.status, 'pending')
    assert.equal(proposalOf(service, taskId, '问题讨论.pdf').confidenceTier, 'low')
  })

  it('相似但不同名的文件各自返回小类，不使用代表文件的结果', async () => {
    const text = '园区周末将暂停供水，请居民在维护窗口前准备。恢复时间和咨询联系方式由社区统一公布。'
    const count = 34
    for (let index = 0; index < count; index += 1) await touch(scanRoot, `附件-${index}-通行告示.txt`, text)
    const rec = recorder((files) => files.map((file, index) => ({
      fileIndex: index + 1, subdir: '通行告示', topic: null, keywords: [],
      confidenceTier: 'high' as const, reason: file.fileName,
    })).reverse())
    const service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, (config) => ({
      ...rec.factory(config),
      async listModels() { throw new Error('本次分类无需列表发现') },
      async embedTexts() { throw new Error('本次分类无需嵌入') },
    }))
    service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'fake-model' })
    const taskId = await scanNewTask(service)
    const suggestions = service.listProposals(taskId).items.filter((item) => item.fileName.startsWith('附件-'))
    assert.equal(rec.calls.flat().filter((file) => file.fileName.startsWith('附件-')).length, count)
    assert.equal(suggestions.length, count)
    assert.ok(suggestions.every((item) => item.reason.includes(item.fileName)), '模型乱序回传仍按编号对齐')
    assert.ok(suggestions.every((item) => item.topic === '其他资料' && item.confidenceTier === 'medium' && item.status === 'pending'))

  })

  it('模型分批尝试全部 105 个歧义文件，前两批超时也不停止', async () => {
    for (let index = 0; index < 104; index += 1) {
      await touch(scanRoot, `附件-${index}.txt`, '东门改为单向通行，车辆从北门驶出。')
    }
    let attempts = 0
    const rec = recorder((files) => {
      attempts += 1
      if (attempts <= 2) throw new ModelRequestError('模型请求超时', 'timeout')
      return files.map(({ fileName }) => ({
        fileName, subdir: '通行告示', topic: null, keywords: [], confidenceTier: 'high', reason: '通行告示',
      }))
    })
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)
    assert.equal(rec.calls.flat().length, 105)
    assert.ok(rec.calls.every((batch) => batch.length <= 20))
    const customs = service.listProposals(taskId).items.filter((proposal) => proposal.topic === '其他资料')
    assert.equal(customs.length, 65)
    assert.ok(customs.every((proposal) => proposal.confidenceTier === 'medium' && proposal.status === 'pending'))
    assert.equal(existsSync(join(scanRoot, '通行告示')), false)
  })

  it('模型新目录须确认，执行阶段发现目录联接时拒绝移动', async () => {
    const rec = recorder((files) => files.map(({ fileName }) => ({
      fileName, subdir: '通行告示', topic: null, keywords: [], confidenceTier: 'high', reason: '通行告示',
    })))
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)
    const apple = proposalOf(service, taskId, '苹果.txt')
    assert.equal(apple.targetPath, join(scanRoot, '其他资料', '苹果.txt'))
    assert.equal(apple.status, 'pending')
    assert.equal(apple.confidenceTier, 'medium')
    assert.equal(service.patchProposals(taskId, [{ op: 'confirm', proposalIds: [apple.id] }]).applied, 1)
    await symlink(workDir, join(scanRoot, '其他资料'), process.platform === 'win32' ? 'junction' : 'dir')
    const report = await service.execute(taskId)
    assert.equal(report.items[0]?.errorCode, 'E_PATH_OUT_OF_SCOPE')
    assert.equal(existsSync(join(workDir, '苹果.txt')), false)
    assert.equal(existsSync(join(scanRoot, '苹果.txt')), true)
  })

  it('文件名用途明确时仍提取并保存正文，无冲突则跳过模型', async () => {
    await touch(scanRoot, '财务部电子发票.txt', '开票日期与金额')
    await touch(scanRoot, '项目会议纪要.txt', '整理参会人员与待办事项')
    await touch(scanRoot, '房屋租赁合同.txt', '约定合同期限')
    const rec = recorder()
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)

    assert.deepEqual(rec.calls.flat().map((file) => file.fileName), ['苹果.txt'])
    for (const [name, target] of [
      ['财务部电子发票.txt', '票据'],
      ['项目会议纪要.txt', '会议纪要'],
      ['房屋租赁合同.txt', '合同协议'],
    ] as const) {
      const proposal = proposalOf(service, taskId, name)
      assert.ok(dirname(proposal.targetPath).endsWith(target))
      assert.equal(proposal.confidenceTier, 'high')
      assert.equal(proposal.confidenceEvidence?.code, 'nameAndBody')
      assert.ok(proposal.snippet.length > 0)
      assert.doesNotMatch(proposal.reason, /跳过正文提取/)
    }
  })

  it('文件名明确、正文可读且无冲突时保留中档，不再请求模型', async () => {
    const name = '项目计划.md'
    const text = '沿着湖边漫步，夕阳的倒影消失在水面。'
    await touch(scanRoot, name, text)
    const rec = recorder(files => files.map(({ fileName }) => ({
      fileName, subdir: '项目计划', topic: '项目计划', keywords: ['项目计划'],
      confidenceTier: 'high', reason: '项目计划',
    })))
    const service = await newService(rec.factory)
    const item = proposalOf(service, await scanNewTask(service), name)
    assert.equal(item.confidenceTier, 'medium')
    assert.equal(dirname(item.targetPath), join(scanRoot, '办公与项目', '项目任务'))
    assert.match(item.reason, /项目任务/)
    assert.equal(item.snippet, text)
    assert.equal(rec.calls.flat().some(entry => entry.fileName === name), false)
  })

  it('正文明确实验报告线索时按实验报告归入中档，不因课程作业泛化字段落入未归类', async () => {
    const name = '实验3 软件2413苏伟发202421332090.md'
    await touch(scanRoot, name,
      '实验过程：使用天平称量样品。实验结果：测得 3.2 kg。要求：独立完成并提交报告。课程：软件工程。')
    const rec = recorder(files => files.map(({ fileName }) => ({
      fileName, subdir: '实验任务', topic: '实验任务', keywords: [], confidenceTier: 'high' as const, reason: '按实验任务归档',
    })))
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)
    const item = proposalOf(service, taskId, name)
    assert.equal(item.confidenceTier, 'medium')
    assert.equal(item.targetPath, join(scanRoot, '学术科研', '实验报告', name))
    assert.equal(item.confidenceEvidence?.code, 'limitedBody')
    assert.ok(!rec.calls.flat().some(entry => entry.fileName === name), '正文已明确实验报告用途时不应再请求模型')
  })

  it('正文能够独立确定用途时直接给中档，不重复请求模型', async () => {
    const name = '附件-采购清单.txt'
    await touch(scanRoot, name, '供应商：华南公司\n交货日期：2026-12-01')
    const rec = recorder()
    const service = await newService(rec.factory)
    const task = await scanNewTask(service)
    const item = proposalOf(service, task, name)
    assert.equal(item.confidenceTier, 'medium')
    assert.ok(dirname(item.targetPath).endsWith('采购订单'))
    assert.equal(rec.calls.flat().some(entry => entry.fileName === name), false)
  })

  it('规则直接采用独立的正文用途证据，包括超出预览长度的证据', async () => {
    const name = '实验样本整理.txt'
    const named = '第一轮实验报告.txt'
    const body = '阅读说明。'.repeat(90) +
      '\n实验步骤：使用量具记录四组读数。\n实验结果：测得 3.2 kg。'
    await touch(scanRoot, name, '实验材料。' + body)
    await touch(scanRoot, named, body)
    const rec = recorder(files => files.map(({ fileName }) => ({
      fileName, subdir: '实验报告', topic: '实验报告', keywords: ['不存在的实验结果'],
      confidenceTier: 'low', reason: '建议复核，没有给出原文',
    })))
    const service = await newService(rec.factory)
    const task = await scanNewTask(service)
    const item = proposalOf(service, task, named)
    assert.ok(rec.calls.flat().every(file => file.fileName !== name && file.fileName !== named))
    assert.equal(item.confidenceTier, 'high')
    assert.equal(item.confidenceEvidence?.fileNameClue, '实验')
    assert.equal(proposalOf(service, task, name).confidenceTier, 'medium')
    assert.equal(item.confidenceEvidence?.modelReason, null)
    assert.equal(item.confidenceEvidence?.excerpts.length, 2)
    assert.ok(item.confidenceEvidence?.excerpts.every(excerpt =>
      item.confidenceEvidence?.snapshot.slice(excerpt.start, excerpt.end) === excerpt.text))
  })

  it('规则确认名实冲突后直接留待复核，每轮只抽取一次正文', async context => {
    const sends = context.mock.method(Worker.prototype, 'postMessage')
    const name = '财务报表.md'
    const text = '演出安排：演员提前到达舞台彩排，主持人核对节目单。'
    await touch(scanRoot, name, text)
    const rec = recorder(files => files.map(({ fileName }) => ({
      fileName, subdir: '演出安排', topic: '演出安排', keywords: ['舞台', '演员'],
      confidenceTier: 'high', reason: '演员彩排和节目单',
    })))
    const service = await newService(rec.factory)
    for (let round = 0; round < 2; round++) {
      const item = proposalOf(service, await scanNewTask(service), name)
      assert.equal(item.snippet, text)
      const parses = sends.mock.calls.filter(call => {
        const message = call.arguments[0] as { path?: string; kind?: string }
        return message?.kind === 'extractSnippet' && message.path === join(scanRoot, name)
      })
      assert.equal(parses.length, round + 1, '每轮扫描只向正文解析 worker 提交一次该文件')
      assert.equal(item.targetPath, join(scanRoot, '未归类', name))
      assert.equal(item.confidenceTier, 'low')
      assert.match(item.reason, /财务报表.*演出安排.*冲突/)
    }
    assert.ok(rec.calls.flat().every(entry => entry.fileName !== name))
  })

  it('D-01：开放用途可由模型独立归入中档，危险或无效候选集中复核', async () => {
    const samples = [
      ['甲', '排练调度', '弦乐组周六在北厅合排，打击乐组下午两点入场。'],
      ['乙', '湿地观测', '晨间在芦苇荡发现三只白鹭，傍晚沿河岸记录到两只灰鹤。'],
      ['丙', '窑炉烧制', '素坯晾干后施透明釉，缓慢升温至一千二百度并保温半小时。'],
      ['丁', '夜班交接', '请填写：______'],
      ['戊', '夜班交接', '收银台台账与仓库收货记录已经核验。'],
    ] as const
    for (const [id, , text] of samples) await touch(scanRoot, id + '.md', text)
    const rec = recorder(inputs => inputs.map(({ fileName }) => {
      const leaf = samples.find(([id]) => fileName === id + '.md')?.[1] ?? '未归类'
      return { fileName, subdir:leaf, topic:fileName === '甲.md' ? '创作与设计' : leaf, keywords:[], confidenceTier:'low', reason:'',
        purposeQuote: fileName === '戊.md' ? '值班人员已交接' : undefined }
    }))
    const service = await newService(rec.factory)
    for (let round = 0; round < 2; round++) {
      const task = await scanNewTask(service)
      for (const [id, leaf] of samples) {
        const item = proposalOf(service, task, id + '.md')
        const review = id === '丁'
        assert.equal(item.confidenceTier, review ? 'low' : 'medium')
        assert.equal(item.targetPath, id === '甲' ? join(scanRoot, '创作与设计', '其他资料', item.fileName)
          : join(scanRoot, review ? '未归类' : '其他资料', item.fileName))
        assert.equal(item.confidenceEvidence?.code, id === '丁' ? 'template' : 'modelPurpose')
        if (id !== '丁') assert.deepEqual(item.confidenceEvidence?.excerpts, [])
        else assert.equal(item.confidenceEvidence?.suggestedDirectory, join(scanRoot, '其他资料'))
        if (id === '戊') assert.equal(item.confidenceEvidence?.suggestedDirectory, undefined)
      }
    }
    assert.equal(rec.calls.flat().filter(item => samples.some(([id]) => item.fileName === id + '.md')).length, samples.length)
  })

  it('同一条模型响应提交小类和引文，引文定位只影响原文展示', async () => {
    const quote = '班组须于周五提交夜班交接表'
    const files = ['普通材料甲.md', '普通材料乙.md', '普通材料丙.md']
    await touch(scanRoot, files[0]!, quote + '。值班人员在周四确认。')
    await touch(scanRoot, files[1]!, '班组在周五核对差旅发票和餐费。')
    await touch(scanRoot, files[2]!, '实际量具登记结束后请归还仓库。')
    const rec = recorder(inputs => inputs.map(({ fileName }) => ({
      fileName, subdir: '夜班交接', topic: '夜班交接', keywords: [],
      confidenceTier: 'low', reason: '',
      purposeQuote: fileName === files[2] ? '实际量具登记结束后请归还仓库' : quote,
    })))
    const service = await newService(rec.factory)
    for (let round = 0; round < 2; round++) {
      const task = await scanNewTask(service)
      const evidence = proposalOf(service, task, files[0]!).confidenceEvidence!
      assert.equal(proposalOf(service, task, files[0]!).confidenceTier, 'medium')
      assert.equal(proposalOf(service, task, files[1]!).confidenceTier, 'medium')
      assert.deepEqual(proposalOf(service, task, files[1]!).confidenceEvidence?.excerpts, [])
      assert.equal(proposalOf(service, task, files[2]!).confidenceTier, 'medium')
      assert.equal(evidence.source, 'modelReason')
      assert.equal(evidence.excerpts[0]?.text, quote)
      assert.equal(evidence.snapshot.slice(evidence.excerpts[0]!.start, evidence.excerpts[0]!.end), quote)
    }
    assert.equal(rec.calls.flat().filter(item => files.includes(item.fileName)).length, files.length)
  })

  it('冲突时模型离线仍保存片段并留待复核，文件名与正文相互印证时给高档', async () => {
    const text = '教育经历、工作经历、求职意向及个人技能'
    await touch(scanRoot, '财务报表.md', text)
    await touch(scanRoot, '季度财务报表.md', '本季度营业收入包括舞台租赁费用。')
    const rec = recorder(() => { throw new Error('offline') })
    const service = await newService(rec.factory)
    const id = await scanNewTask(service)
    const item = proposalOf(service, id, '财务报表.md')
    assert.equal(item.snippet, text)
    assert.equal(item.confidenceTier, 'low')
    assert.match(item.reason, /财务报表.*求职材料.*冲突/)
    assert.ok(!rec.calls.flat().some(file => file.fileName === '季度财务报表.md'))
    assert.equal(proposalOf(service, id, '季度财务报表.md').confidenceTier, 'high')
    assert.equal(proposalOf(service, id, '季度财务报表.md').confidenceEvidence?.code, 'nameAndBody')
  })

  it('非歧义文件不发请求，模型只收到未命中的文件', async () => {
    const rec = recorder()
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)

    assert.equal(rec.calls.length, 1, '只应发起一次模型请求')
    assert.deepEqual(
      rec.calls[0]!.map((file) => file.fileName),
      ['苹果.txt'],
      '非歧义文件不得进入模型请求',
    )
    assert.equal(rec.calls[0]![0]!.relPath, '苹果.txt', '只发相对路径（BR-08）')

    const apple = proposalOf(service, taskId, '苹果.txt')
    assert.ok(dirname(apple.targetPath).endsWith('笔记'), '模型结果应进入建议层')
    assert.equal(apple.confidenceTier, 'medium')

    const experiment = proposalOf(service, taskId, '实验报告.txt')
    assert.ok(dirname(experiment.targetPath).endsWith('实验报告'), '非歧义文件保持本地规则结果')
    assert.equal(experiment.confidenceTier, 'high')
  })

  it('全部非歧义时零模型请求', async () => {
    await cleanup(scanRoot)
    scanRoot = await makeTempDir('folio-ambiguity-clean-')
    await touch(scanRoot, '实验报告.txt', '本实验完成了数据采集')

    const rec = recorder()
    const service = await newService(rec.factory)
    await scanNewTask(service)
    assert.equal(rec.calls.length, 0, '没有歧义文件时不应调用模型')
  })
})

describe('模型结果缓存：键 = 模型输入摘要', () => {
  it('同一任务内容二次扫描命中缓存，不重复请求', async () => {
    const rec = recorder()
    const service = await newService(rec.factory)

    const first = await scanNewTask(service)
    assert.equal(rec.calls.length, 1)

    const second = await scanNewTask(service)
    assert.equal(rec.calls.length, 1, '第二次扫描应命中缓存')

    const apple = proposalOf(service, second, '苹果.txt')
    assert.ok(dirname(apple.targetPath).endsWith('笔记'), '缓存结果仍进入建议层')
    assert.equal(apple.confidenceTier, 'medium')
    assert.ok(first)
  })

  it('同内容不同文件名不命中缓存（文件名是模型输入）', async () => {
    const rec = recorder()
    const service = await newService(rec.factory)
    await scanNewTask(service)
    assert.equal(rec.calls.length, 1)

    await touch(scanRoot, '苹果副本.txt', '水果的营养价值')
    await scanNewTask(service)

    assert.equal(rec.calls.length, 2, '改名后必须重新判定')
    assert.deepEqual(
      rec.calls[1]!.map((file) => file.fileName),
      ['苹果副本.txt'],
    )
  })
})

describe('E06：模型失败不阻塞扫描', () => {
  it('请求抛错时任务完成，歧义文件回退规则分类', async () => {
    const rec = recorder(() => {
      throw new Error('provider down')
    })
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)

    assert.equal(rec.calls.length, 1)
    const apple = proposalOf(service, taskId, '苹果.txt')
    assert.ok(dirname(apple.targetPath).endsWith('未归类'), '失败时回退规则分类')
    assert.equal(apple.confidenceTier, 'low')
    assert.equal(service.getTask(taskId).status, 'ready', '任务不得因模型失败而失败')
  })

  it('模型漏项时按 fileName 回填，缺失项单独回退规则（不让整批作废）', async () => {
    await touch(scanRoot, '香蕉.txt', '香蕉的种植方法')
    const rec = recorder(() => [
      {
        fileName: '苹果.txt',
        subdir: '笔记',
        topic: '笔记',
        keywords: ['水果'],
        confidenceTier: 'medium' as const,
        reason: '按文件名判断为笔记',
      },
    ])
    const service = await newService(rec.factory)
    const taskId = await scanNewTask(service)

    const apple = proposalOf(service, taskId, '苹果.txt')
    assert.ok(dirname(apple.targetPath).endsWith('笔记'), '模型回填应落到对应文件')
    assert.equal(apple.confidenceTier, 'medium')

    const banana = proposalOf(service, taskId, '香蕉.txt')
    assert.ok(dirname(banana.targetPath).endsWith('未归类'), '漏掉的条目应回退规则分类')
    assert.equal(banana.confidenceTier, 'low')
  })
})
