import assert from 'node:assert/strict'
import { basename, join, relative } from 'node:path'
import { describe, it } from 'node:test'
import { analyzeRuleMatches, type Classification } from '../src/domain/classify.ts'
import { openDatabase } from '../src/domain/db.ts'
import type { SnippetResult } from '../src/domain/content.ts'
import { ModelRequestError, type ModelFilePayload, type ModelSuggestion } from '../src/domain/model.ts'
import { TaskService } from '../src/domain/service.ts'
import type { FileType, ScannedFile, Task } from '../src/domain/types.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

const body = '沿岸设有三个观测点。由入口向东依次采样，复核间距后绘出位置并记录每段平均水位。次日按同一路径复测。'
const directoryReason = /^本地目录分组，两份代表文件分类一致/
type Reply = (batch: ModelFilePayload[], request: number) => ModelSuggestion[]

function suggestion(fileIndex: number, subdir = '课件', reason = '授课内容'): ModelSuggestion {
  return { fileIndex, subdir, keywords: ['水位'], confidenceTier: 'medium', topic: null, reason }
}

async function withScope(
  enabled: boolean,
  run: (root: string, db: ReturnType<typeof openDatabase>) => Promise<void>,
) {
  const root = await makeTempDir('folio-directory-group-')
  const db = openDatabase(':memory:')
  const previous = process.env.FOLIOMIND_DIRECTORY_GROUP
  if (enabled) process.env.FOLIOMIND_DIRECTORY_GROUP = '1'
  else delete process.env.FOLIOMIND_DIRECTORY_GROUP
  try {
    await run(root, db)
  } finally {
    if (previous === undefined) delete process.env.FOLIOMIND_DIRECTORY_GROUP
    else process.env.FOLIOMIND_DIRECTORY_GROUP = previous
    db.close()
    await cleanup(root)
  }
}

function fixture(
  db: ReturnType<typeof openDatabase>,
  reply: Reply = (batch) => batch.map((_, index) => suggestion(index + 1)),
) {
  const calls: ModelFilePayload[][] = []
  const embedded: string[] = []
  const service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, () => ({
    async test() { return { ok: true, latencyMs: 1, error: null } },
    async listModels() { return ['qwen3-embedding:0.6b'] },
    async embedTexts(_model, items) {
      for (const item of items) embedded.push(item)
      return items.map(() => [1, 0])
    },
    async classify(batch) {
      calls.push(batch)
      return reply(batch, calls.length)
    },
  }))
  service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'fake-model' })
  return { service, calls, embedded }
}

function entries(root: string, types: FileType[], directory = join(root, '河岸')): ScannedFile[] {
  return types.map((fileType, index) => {
    const absPath = join(directory, `地点-${String(index).padStart(2, '0')}.txt`)
    return { absPath, relPath: relative(root, absPath), fileType, size: 450, mtimeMs: 0 }
  })
}

const documents = (size: number): FileType[] => Array.from({ length: size }, () => 'document')
const batchSizes = (calls: ModelFilePayload[][]) => calls.map(({ length }) => length)

// 测试歧义与缓存之后的路由时，注入元数据及片段，便于构造枚举的类型兜底通常会滤掉的文件。
async function classify(
  service: TaskService, roots: string[], files: ScannedFile[], getSnippet: (file: ScannedFile, index: number) => string = () => body,
) {
  const task = await service.createTask({ rangeRoots: roots })
  const domain = service as unknown as {
    classifyWithModel(
      task: Task, files: ScannedFile[], failures: Map<string, string>, control: undefined, snippets: Map<string, SnippetResult>,
    ): Promise<Map<string, Classification>>
  }
  const snippets = new Map(files.map((file, index) => [file.absPath, {
    snippet: getSnippet(file, index), note: null,
  }]))
  return domain.classifyWithModel(task, files, new Map(), undefined, snippets)
}

describe('目录级分组（FR-06）', () => {
  it('六份零候选文档仅发送按路径选出的两份代表，并验证成员片段和缓存', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      const files = entries(root, documents(6)).reverse()
      assert.ok(files.every((file) => analyzeRuleMatches(file, body).matchedSubdirs.length === 0))
      const result = await classify(service, [root], files, (_file, i) => body + i)
      assert.deepEqual(batchSizes(calls), [2])
      assert.deepEqual(calls.flat().map(({ fileName }) => fileName), ['地点-00.txt', '地点-03.txt'])
      assert.equal(result.size, 6)
      assert.equal([...result.values()].filter(({ reason }) => directoryReason.test(reason)).length, 4)
      assert.equal(result.get(files[0]!.absPath)?.snippet, body + '0')
      assert.deepEqual(result.get(files[0]!.absPath)?.keywords, [])
      assert.equal(db.prepare('SELECT count(*) AS n FROM model_cache').get()?.n, 2)
      calls.length = 0
      await classify(service, [root], files, (_file, i) => body + i)
      assert.deepEqual(batchSizes(calls), [4], '两份代表走已有缓存，余下四份不足以成组')
    })
  })

  it('低于八成的类型占比排除目录，包括六份中的 2/6 和十份中的 4/10', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      for (const types of [
        ['document', 'document', 'other', 'other', 'archive', 'archive'],
        [...documents(4), 'other', 'other', 'image', 'image', 'archive', 'archive'],
      ] satisfies FileType[][]) {
        const files = entries(root, types, join(root, String(types.length)))
        await classify(service, [root], files)
        assert.deepEqual(batchSizes(calls), [types.length])
        calls.length = 0
      }
    })
  })

  it('三种不同规则候选排除整组，仍按原批次判断', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      const files = entries(root, documents(6))
      for (const [i, name] of ['实验任务', '论文提纲', '笔记摘要-论文提纲'].entries()) {
        files[i]!.absPath = join(root, '河岸', name + '.txt')
        files[i]!.relPath = relative(root, files[i]!.absPath)
      }
      const rules = files.map((file) => analyzeRuleMatches(file, body))
      assert.ok(rules.every(({ isAmbiguous }) => isAmbiguous))
      assert.equal(new Set(rules.flatMap(({ matchedSubdirs }) => matchedSubdirs)).size, 3)
      await classify(service, [root], files)
      assert.deepEqual(batchSizes(calls), [6])
    })
  })

  it('五份待判文件低于阈值，五份全送', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      await classify(service, [root], entries(root, documents(5)))
      assert.deepEqual(batchSizes(calls), [5])
    })
  })

  it('只有一份足够长的正文时整组退回原批次', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      await classify(service, [root], entries(root, documents(6)), (_file, i) => i === 3 ? body : '短片段')
      assert.deepEqual(batchSizes(calls), [6])
    })
  })

  it('代表分歧时补发其余四份，每份只上送一次', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db, (batch, request) =>
        batch.map((_, index) => request === 1 && index === 1 ? suggestion(2, '笔记', '随记内容') : suggestion(index + 1)))
      const result = await classify(service, [root], entries(root, documents(6)))
      assert.deepEqual(batchSizes(calls), [2, 4])
      assert.equal(new Set(calls.flat().map(({ relPath }) => relPath)).size, 6)
      assert.ok([...result.values()].every(({ reason }) => !directoryReason.test(reason)))
    })
  })

  it('代表一致的成员缺少小类证据，承接课件目标并经判据 B 保持低档', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      for (const file of entries(root, documents(6))) await touch(root, file.relPath, body)
      const task = await service.createTask({ rangeRoots: [root] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const proposals = service.listProposals(task.id).items
      const inherited = proposals.filter(({ reason }) => directoryReason.test(reason))
      assert.deepEqual(batchSizes(calls), [2])
      assert.equal(inherited.length, 4)
      assert.equal(proposals.filter(({ confidenceTier }) => confidenceTier === 'medium').length, 2)
      for (const member of inherited) {
        assert.equal(member.confidenceTier, 'low')
        assert.equal(member.targetPath, join(root, '教学相关', '课件', basename(member.fileName)))
        assert.ok(member.snippet.includes('平均水位'))
      }
    })
  })

  it('直接父目录相同时也按来源授权根拆分，重叠枚举不能拼凑阈值', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      const inner = join(root, '河岸')
      await touch(inner, '许可目录.txt', body)
      const files = entries(root, documents(6), inner)
      for (const file of files.slice(3)) file.relPath = basename(file.absPath)
      await classify(service, [root, inner], files)
      assert.deepEqual(batchSizes(calls), [6])
    })
  })

  it('关闭时维持原计划的一批六份，不产生目录复用结果', async () => {
    await withScope(false, async (root, db) => {
      const { service, calls } = fixture(db)
      const files = entries(root, documents(6))
      const result = await classify(service, [root], files)
      assert.deepEqual(batchSizes(calls), [6])
      assert.deepEqual(calls.flat().map(({ relPath }) => relPath), files.map(({ relPath }) => relPath))
      assert.ok([...result.values()].every(({ reason }) => !directoryReason.test(reason)))
    })
  })

  it('图片与压缩包先走类型兜底，五份文档不能靠媒体补足待判数', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db)
      for (const file of entries(root, documents(5))) await touch(root, file.relPath, body)
      await touch(root, join('河岸', '河湾.png'))
      await touch(root, join('河岸', '岸边.zip'))
      const task = await service.createTask({ rangeRoots: [root] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      assert.deepEqual(batchSizes(calls), [5])
      const proposals = service.listProposals(task.id).items
      assert.equal(proposals.filter(({ reason }) => reason.startsWith('按文件类型归档')).length, 2)
      assert.ok(proposals.every(({ reason }) => !directoryReason.test(reason)))
    })
  })

  it('目录成员不进入向量计划，其余候选仍按原语义分组', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls, embedded } = fixture(db)
      const rest = Array.from({ length: 34 }, (_, i) => entries(root, documents(1), join(root, '上游', `分段-${i}`))[0]!)
      const result = await classify(service, [root], [...entries(root, documents(6)), ...rest])
      assert.equal(embedded.length, 34)
      assert.ok(embedded.every((value) => value.startsWith('地点-00.txt\n')))
      assert.deepEqual(batchSizes(calls), [2, 2])
      assert.equal([...result.values()].filter(({ reason }) => directoryReason.test(reason)).length, 4)
      assert.equal([...result.values()].filter(({ reason }) => reason.startsWith('本地语义分组')).length, 32)
    })
  })

  it('代表超时释放其余成员，已失败代表沿用模型错误降级', async () => {
    await withScope(true, async (root, db) => {
      const { service, calls } = fixture(db, (batch, request) => {
        if (request === 1) throw new ModelRequestError('超时', 'timeout')
        return batch.map((_, index) => suggestion(index + 1))
      })
      const result = await classify(service, [root], entries(root, documents(6)))
      assert.deepEqual(batchSizes(calls), [2, 4])
      assert.equal(result.size, 4)
      assert.ok([...result.values()].every(({ reason }) => !directoryReason.test(reason)))
    })
  })
})
