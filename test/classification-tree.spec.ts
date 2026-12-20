/** 本机目录树建议、预览与确认后的移动（FR-06~FR-11、BR-01/04/06/07）。 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, symlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { deriveCategoryRoots } from '../src/domain/category-roots.ts'
import { confirmedLeaves, dominantTopicFor } from '../src/domain/category-memory.ts'
import { canonicalLeaf, FOLDED_PRESET_SUBDIRS, isBroadCategoryLeaf, LEAF_EVIDENCE } from '../src/domain/category-topics.ts'
import { CLASSIFICATION_SUBDIRS } from '../src/domain/classify.ts'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { ModelRequestError, type ModelFilePayload, type OpenAIClient } from '../src/domain/model.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, snapshotTree, touch } from './helpers.ts'

type GroupCategories = OpenAIClient['groupCategories']

let workDir: string
let scanRoot: string
let db: Database

beforeEach(async () => {
  workDir = await makeTempDir('folio-tree-work-')
  scanRoot = await makeTempDir('folio-tree-scan-')
  db = openDatabase(join(workDir, 'folio.db'))
})

afterEach(async () => {
  db.close()
  // 先删除含有目录联接的扫描目录，再删除它指向的工作目录，避免悬空联接导致清理失败。
  await cleanup(scanRoot)
  await cleanup(workDir)
})

function createService(
  groupCategories: GroupCategories,
  leafCalls: ModelFilePayload[] = [],
  subdirForFile: (fileName: string) => string = (fileName) => ({
    '资料未定.txt': '未归类', '测量结果.txt': '测量结果',
  })[fileName] ?? '发布步骤',
  evidence: string[] = [],
  reasonForLeaf: (subdir: string) => string = (subdir) => `用途依据：${LEAF_EVIDENCE.get(canonicalLeaf(subdir))?.[0] ?? subdir}`,
): TaskService {
  const service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, () => ({
    async test() { return { ok: true, latencyMs: 1, error: null } },
    async listModels() { return ['fake-model'] },
    async classify(files) {
      leafCalls.push(...files)
      return files.map((file, index) => {
        const subdir = subdirForFile(file.fileName)
        return { fileIndex: index + 1, subdir, topic: null, keywords: evidence,
          confidenceTier: 'high', reason: reasonForLeaf(subdir) }
      })
    },
    groupCategories,
  }))
  service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'fake-model' })
  return service
}

describe('按规则优先补充媒体类型落位（FR-06）', () => {
  for (const [fileName, leaf] of [
    ['a.png', '图片'], ['IMG_4821.jpg', '图片'], ['资料包.zip', '压缩包'], ['旅行.mp4', '视频'],
  ] as const) {
    it(`${fileName} 无唯一用途时进入${leaf}桶并标为中档`, async () => {
      await touch(scanRoot, fileName, 'x')
      const service = new TaskService(db, fakePolicy())
      const task = await service.createTask({ rangeRoots: [scanRoot], includeTypes: ['image', 'archive', 'video'] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      assert.equal(proposal?.targetPath, join(scanRoot, '其他资料', leaf, fileName))
      assert.equal(proposal?.topic, '其他资料')
      assert.equal(proposal?.confidenceTier, 'medium')
      assert.deepEqual(proposal?.keywords, [])
      assert.equal(proposal?.snippet, '')
    })
  }

  it('课件.zip 仅命中文件名且正文不可核验时集中复核', async () => {
    await touch(scanRoot, '课件.zip', 'x')
    const service = new TaskService(db, fakePolicy())
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '未归类', '课件.zip'))
    assert.match(proposal?.reason ?? '', /文件名包含「课件」/)
  })

  it('不同用途的多个规则候选回落到类型目录', async () => {
    const fileName = '课件作业.zip'
    await touch(scanRoot, fileName, 'x')
    const service = new TaskService(db, fakePolicy())
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '其他资料', '压缩包', fileName))
    assert.equal(proposal?.reason, '按文件类型归档（压缩包），未依据内容判断')
  })

  it('三种兜底媒体既不请求模型，也不会进入未归类', async () => {
    for (const name of ['IMG_4821.jpg', '资料包.zip', '旅行.mp4']) await touch(scanRoot, name, 'x')
    const leafCalls: ModelFilePayload[] = []
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls += 1; return [] }, leafCalls)
    const task = await service.createTask({ rangeRoots: [scanRoot], includeTypes: ['image', 'archive', 'video'] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.equal(leafCalls.length, 0)
    assert.equal(groupingCalls, 0)
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 3)
    for (const { targetPath, reason, confidenceTier } of proposals) {
      assert.ok(!targetPath.includes('未归类'))
      assert.match(reason, /按文件类型归档/)
      assert.equal(confidenceTier, 'medium')
    }
  })

  it('同批模型给文档命名为照片或图像时，图片仍走自己的类型桶', async () => {
    await touch(scanRoot, 'IMG_4821.jpg', 'x')
    await touch(scanRoot, '甲.txt', 'x')
    await touch(scanRoot, '乙.txt', 'x')
    const leafCalls: ModelFilePayload[] = []
    const grouped: string[] = []
    const service = createService(async (categories) => {
      grouped.push(...categories.map(({ subdir }) => subdir))
      return categories.map(({ subdir }, index) => ({ categoryIndex: index + 1, topic: '其他资料', subdir }))
    }, leafCalls, (name) => name === '甲.txt' ? '照片' : '图像')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(leafCalls.map(({ fileName }) => fileName).sort(), ['乙.txt', '甲.txt'].sort())
    assert.deepEqual(grouped.sort(), ['照片', '图像'].sort())
    const image = service.listProposals(task.id).items.find(({ fileName }) => fileName === 'IMG_4821.jpg')
    assert.equal(image?.targetPath, join(scanRoot, '其他资料', '图片', 'IMG_4821.jpg'))
    assert.equal(image?.confidenceTier, 'medium')
  })

  it('默认扫描包含视频，目标排除仍优先（FR-02、BR-06）', async () => {
    const imagePath = await touch(scanRoot, 'IMG_4821.jpg', 'x')
    await touch(scanRoot, '旅行.mp4', 'x')
    const service = new TaskService(db, fakePolicy())
    const task = await service.createTask({
      rangeRoots: [scanRoot], exclusions: { dirs: [join(scanRoot, '其他资料', '图片')] },
    })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 2)
    assert.equal(proposals.find(p => p.fileName === '旅行.mp4')?.status, 'pending')
    const image = proposals.find(p => p.fileName === 'IMG_4821.jpg')
    assert.equal(image?.targetPath, imagePath)
    assert.equal(image?.status, 'excluded')
    assert.match(image?.reason ?? '', /E_PATH_EXCLUDED/)
  })

  it('高级选项取消视频后只扫描保留的类型（FR-02）', async () => {
    await touch(scanRoot, '照片.jpg', 'x')
    await touch(scanRoot, '旅行.mp4', 'x')
    const service = new TaskService(db, fakePolicy())
    const task = await service.createTask({ rangeRoots: [scanRoot], includeTypes: ['document', 'archive', 'image'] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(service.listProposals(task.id).items.map(p => p.fileName), ['照片.jpg'])
  })
})

describe('扫描复用已确认叶子', () => {
  const leaf = '发布步骤'
  const topic = '系统与技术'
  const reused = /复用本目录已确认的用途/
  const content = '双方逐项核对操作顺序并确认交付。'

  function memoryService(getTopic = () => topic, getLeaf = () => leaf): TaskService {
    return createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: getTopic(), subdir,
    })), [], getLeaf)
  }

  async function seedHistory(service: TaskService, edit?: (taskId: string, ids: string[]) => void, prefix = '初次') {
    for (const name of [`${prefix}交付.txt`, `${prefix}核对.txt`]) await touch(scanRoot, name, content)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const ids = service.listProposals(task.id).items.map(({ id }) => id)
    assert.equal(ids.length, 2)
    edit?.(task.id, ids)
    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: ids }]).applied, 2)
    const execution = await service.execute(task.id)
    assert.equal(execution.counts.success, 2)
    return { task, execution }
  }

  async function scanFollowup(service: TaskService, root = scanRoot, name = '再次交付.txt') {
    await touch(root, name, name === '采购合同.txt' ? '合同约定交付期限。' : content)
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposal = service.listProposals(task.id).items.find(({ fileName }) => fileName === name)
    assert.ok(proposal)
    return proposal
  }

  it('两份真实文件成功执行后，新文件复用同一大类下的叶子按当前模型与正文判中档', async (context) => {
    const service = memoryService()
    await seedHistory(service)
    const prepare = db.prepare.bind(db)
    const spy = context.mock.method(db, 'prepare', (sql: string) => prepare(sql))
    await touch(scanRoot, '另一类交付.txt', content)
    const proposal = await scanFollowup(service)
    assert.equal(proposal.targetPath, join(scanRoot, topic, '其他资料', proposal.fileName))
    assert.equal(proposal.confidenceTier, 'medium')
    assert.doesNotMatch(proposal.reason, reused)
    assert.doesNotMatch(proposal.reason, /模型建议的新目录/)
    assert.equal(spy.mock.calls.filter(({ arguments: [sql] }) => sql.includes('AS user_chosen')).length, 1)
    assert.deepEqual(confirmedLeaves(db, proposal.taskId, scanRoot, '文书档案'), new Set())
  })

  it('已成功撤销的两份文件不纳入叶子历史', async () => {
    let selectedTopic = topic
    const service = memoryService(() => selectedTopic)
    const { task, execution } = await seedHistory(service)
    assert.equal((await service.revert(task.id, { executionId: execution.executionId })).result, 'completed')
    selectedTopic = '其他资料'
    const proposal = await scanFollowup(service)
    assert.equal(proposal.targetPath, join(scanRoot, '其他资料', proposal.fileName))
    assert.doesNotMatch(proposal.reason, reused)
  })

  it('用户指定过目标目录或文件名的已执行项不纳入叶子历史', async () => {
    let selectedTopic = topic
    const service = memoryService(() => selectedTopic)
    await seedHistory(service, (taskId, ids) => {
      assert.equal(service.patchProposals(taskId, [
        { op: 'setTarget', proposalIds: [ids[0]!], targetPath: join(scanRoot, '文书档案', leaf) },
        { op: 'renameFile', proposalIds: [ids[1]!], fileStem: '用户指定的名称' },
      ]).applied, 2)
    })
    selectedTopic = '其他资料'
    const proposal = await scanFollowup(service)
    assert.equal(proposal.targetPath, join(scanRoot, '其他资料', proposal.fileName))
    assert.doesNotMatch(proposal.reason, reused)
  })

  it('同名叶子在另一个授权根不复用', async () => {
    let selectedTopic = topic
    const service = memoryService(() => selectedTopic)
    await seedHistory(service)
    selectedTopic = '其他资料'
    const otherRoot = join(workDir, '另一授权根')
    const proposal = await scanFollowup(service, otherRoot)
    assert.equal(proposal.targetPath, join(otherRoot, '其他资料', proposal.fileName))
    assert.doesNotMatch(proposal.reason, reused)
  })

  it('历史确认过的泛词进入未归类并标为低档', async () => {
    let selectedLeaf = leaf
    const service = memoryService(() => topic, () => selectedLeaf)
    const { task } = await seedHistory(service)
    // 模拟早期版本曾实际落位的泛词叶子。
    db.prepare('UPDATE execution_items SET to_path = replace(to_path, ?, ?) WHERE task_id = ?')
      .run(join(scanRoot, topic, '其他资料'), join(scanRoot, topic, '记录'), task.id)
    db.prepare('UPDATE proposals SET target_path = replace(target_path, ?, ?) WHERE task_id = ?')
      .run(join(scanRoot, topic, '其他资料'), join(scanRoot, topic, '记录'), task.id)
    selectedLeaf = '记录'
    const proposal = await scanFollowup(service)
    assert.deepEqual(confirmedLeaves(db, proposal.taskId, scanRoot, topic), new Set(['记录']))
    assert.equal(proposal.targetPath, join(scanRoot, '未归类', proposal.fileName))
    assert.equal(proposal.confidenceTier, 'low')
    assert.doesNotMatch(proposal.reason, reused)
  })

  it('非预设叶子历史样本不足时使用其他资料，并继续遵守目标排除', async () => {
    let selectedTopic = topic
    const service = memoryService(() => selectedTopic)
    await seedHistory(service)
    selectedTopic = '其他资料'
    const proposal = await scanFollowup(service)
    assert.equal(proposal.targetPath, join(scanRoot, '其他资料', proposal.fileName))
    assert.equal(proposal.confidenceTier, 'medium')
    assert.doesNotMatch(proposal.reason, reused)
    const blocked = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs: [join(scanRoot, '其他资料')] } })
    assert.equal((await scanAndWait(service, blocked.id)).status, 'completed')
    const [blockedProposal] = service.listProposals(blocked.id).items
    assert.equal(blockedProposal?.targetPath, join(scanRoot, '未归类', proposal.fileName))
    assert.doesNotMatch(blockedProposal?.reason ?? '', reused)
  })

  it('仅本地规则也能复用符合条件的历史叶子', async () => {
    const service = memoryService(() => '文书档案', () => '合同协议')
    await seedHistory(service)
    await seedHistory(service, undefined, '补充')
    service.patchModelConfig({ mode: 'rules' })
    const proposal = await scanFollowup(service, scanRoot, '采购合同.txt')
    assert.equal(proposal.targetPath, join(scanRoot, '文书档案', '合同协议', proposal.fileName))
    assert.equal(proposal.confidenceTier, 'medium')
    assert.match(proposal.reason, /按用途映射大类/)
  })
})

describe('已确认目录的高档判定（D-01）', () => {
  const content = '本论文发表于《实验科学》。DOI 10.1000/abc。'

  it('只有正文只有中档，复用目录仍按文件名和正文是否一致定档', async () => {
    const service = new TaskService(db, fakePolicy())
    await touch(scanRoot, '初稿.md', content)
    const first = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, first.id)).status, 'completed')
    const initial = service.listProposals(first.id).items
    assert.equal(initial.length, 1)
    assert.equal(initial[0]?.targetPath, join(scanRoot, '学术科研', '文献', '初稿.md'))
    assert.equal(initial[0]?.confidenceTier, 'medium')
    assert.equal(service.patchProposals(first.id, [{ op: 'confirm', proposalIds: [initial[0]!.id] }]).applied, 1)
    assert.equal((await service.execute(first.id)).counts.success, 1)

    await touch(scanRoot, '续稿.md', content)
    await touch(scanRoot, '续稿文献.md', content)
    const second = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, second.id)).status, 'completed')
    const followup = service.listProposals(second.id).items.find(({ fileName }) => fileName === '续稿.md')
    assert.equal(followup?.targetPath, join(scanRoot, '学术科研', '文献', '续稿.md'))
    assert.equal(followup?.confidenceTier, 'medium')
    assert.match(followup?.reason ?? '', /复用本目录已确认的用途/)
    const named = service.listProposals(second.id).items.find(({ fileName }) => fileName === '续稿文献.md')
    assert.equal(named?.confidenceTier, 'high')
    assert.equal(named?.confidenceEvidence?.code, 'nameAndBody')
  })

  it('模型不可用仍按文件名与正文分别支持定高档', async () => {
    const service = new TaskService(db, fakePolicy(), undefined, undefined, undefined, () => ({
      async test() { return { ok: true, latencyMs: 1, error: null } },
      async listModels() { return ['fake-model'] },
      async classify() { throw new Error('模型不可用') },
      async groupCategories() { return [] },
    }))
    service.patchModelConfig({ mode: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'fake-model' })
    await touch(scanRoot, '草稿文献.md', content)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '学术科研', '文献', '草稿文献.md'))
    assert.equal(proposal?.confidenceTier, 'high')
    assert.equal(proposal?.confidenceEvidence?.code, 'nameAndBody')
  })
})

describe('按用户指定学习大类（FR-06、BR-04、BR-06）', () => {
  const learnedReason = /沿用你此前指定的分类/
  const newName = '新一期会议纪要.txt'
  const text = '会议确定值班名单及新的交接时间。'

  async function executeChosen(count: number, mode: 'chosen' | 'automatic' | 'rename' = 'chosen') {
    const service = new TaskService(db, fakePolicy())
    const prefix = randomUUID()
    for (let index = 0; index < count; index++) await touch(scanRoot, `${mode}-${prefix}-${index}会议纪要.txt`, text)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const items = service.listProposals(task.id).items
    assert.equal(items.length, count)
    const ids = items.map(({ id }) => id)
    if (mode !== 'automatic') assert.equal(service.patchProposals(task.id, [{
      op: 'setTarget', proposalIds: ids, targetPath: join(scanRoot, '学术科研', '会议纪要'),
    }]).applied, count)
    if (mode === 'rename') {
      for (const [index, id] of ids.entries()) assert.equal(service.patchProposals(task.id, [{
        op: 'renameFile', proposalIds: [id], fileStem: `更名纪要-${index}`,
      }]).applied, 1)
    }
    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: ids }]).applied, count)
    assert.equal((await service.execute(task.id)).counts.success, count)
  }

  async function followup(exclude = false) {
    await touch(scanRoot, newName, text)
    const service = new TaskService(db, fakePolicy())
    const task = await service.createTask({ rangeRoots: [scanRoot],
      exclusions: exclude ? { dirs: [join(scanRoot, '学术科研', '会议纪要')] } : undefined })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposal = service.listProposals(task.id).items.find(({ fileName }) => fileName === newName)
    assert.ok(proposal)
    return proposal
  }

  it('自动分类遵守固定归属，手工历史不改变证据档位', async () => {
    await executeChosen(3, 'automatic')
    await executeChosen(1)
    await executeChosen(1)
    const proposal = await followup()
    assert.equal(dominantTopicFor(db, proposal.taskId, scanRoot, '会议纪要'), '办公与项目')
    assert.equal(proposal.targetPath, join(scanRoot, '办公与项目', '会议纪要', newName))
    assert.equal(proposal.confidenceTier, 'high')
    assert.doesNotMatch(proposal.reason, learnedReason)
  })

  it('单次指定继续采用固定映射', async () => {
    await executeChosen(1)
    const proposal = await followup()
    assert.equal(proposal.targetPath, join(scanRoot, '办公与项目', '会议纪要', newName))
    assert.doesNotMatch(proposal.reason, learnedReason)
  })

  it('一次批量指定两份文件只算一次用户偏好', async () => {
    await executeChosen(2)
    const proposal = await followup()
    assert.equal(proposal.targetPath, join(scanRoot, '办公与项目', '会议纪要', newName))
    assert.doesNotMatch(proposal.reason, learnedReason)
  })

  for (const inaccessible of ['排除', '越界'] as const) {
    it(`历史目标${inaccessible}时回退到固定映射`, async () => {
      await executeChosen(1)
      await executeChosen(1)
      if (inaccessible === '越界') {
        await rename(join(scanRoot, '学术科研'), join(scanRoot, '已迁移资料'))
        await symlink(workDir, join(scanRoot, '学术科研'), process.platform === 'win32' ? 'junction' : 'dir')
      }
      const proposal = await followup(inaccessible === '排除')
      assert.equal(proposal.targetPath, join(scanRoot, '办公与项目', '会议纪要', newName))
      assert.doesNotMatch(proposal.reason, learnedReason)
    })
  }

  it('重命名条目不会累计成用户指定分类', async () => {
    await executeChosen(2, 'rename')
    const proposal = await followup()
    assert.equal(proposal.targetPath, join(scanRoot, '办公与项目', '会议纪要', newName))
    assert.doesNotMatch(proposal.reason, learnedReason)
  })
})

describe('按历史和同批次补齐具体大类', () => {
  const documentTopic = '文书档案'
  const otherTopic = '其他资料'
  const body = '双方约定了本次交付日期与核对办法。'

  function contracts(topicFor: (subdir: string) => string, leafFor = (_name: string) => '合同协议'): TaskService {
    return createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: topicFor(subdir), subdir,
    })), [], leafFor)
  }

  async function scan(service: TaskService, root = scanRoot) {
    const task = await service.createTask({ rangeRoots: [root] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    return { task, items: service.listProposals(task.id).items }
  }

  async function executeHistory(service: TaskService, count: number, label = '历史样本') {
    for (let index = 0; index < count; index += 1) await touch(scanRoot, `${label}-${index}.txt`, body)
    const { task, items } = await scan(service)
    assert.equal(items.length, count)
    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: items.map(({ id }) => id) }]).applied, count)
    const execution = await service.execute(task.id)
    assert.equal(execution.counts.success, count)
    return { task, execution }
  }

  async function scanNew(service: TaskService, root = scanRoot) {
    const name = '新到文件.txt'
    await touch(root, name, body)
    const { task, items } = await scan(service, root)
    const proposal = items.find(({ fileName }) => fileName === name)
    assert.ok(proposal)
    return { task, proposal }
  }

  it('同根四次成功执行提供主导大类并给中档', async () => {
    let topic = documentTopic
    const service = contracts(() => topic)
    await executeHistory(service, 4)
    topic = otherTopic
    const { task, proposal } = await scanNew(service)
    assert.equal(dominantTopicFor(db, task.id, scanRoot, '合同协议'), documentTopic)
    assert.equal(proposal.targetPath, join(scanRoot, documentTopic, '合同协议', proposal.fileName))
    assert.equal(proposal.confidenceTier, 'medium')
    assert.match(proposal.reason, /按用途映射大类/)
  })

  it('历史样本不足时使用映射的大类', async () => {
    let topic = documentTopic
    const service = contracts(() => topic)
    await executeHistory(service, 2)
    topic = otherTopic
    const { task, proposal } = await scanNew(service)
    assert.equal(dominantTopicFor(db, task.id, scanRoot, '合同协议'), undefined)
    assert.equal(proposal.targetPath, join(scanRoot, documentTopic, '合同协议', proposal.fileName))
    assert.doesNotMatch(proposal.reason, /沿用本目录历史大类/)
  })

  it('合同的固定归属不被历史或模型覆盖', async () => {
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls += 1; return [] }, [], () => '合同协议')
    const { task, execution } = await executeHistory(service, 10)
    // 模拟升级前已执行的归档记录，九份在不同于默认映射的大类下。
    const update = db.prepare('UPDATE execution_items SET to_path = ? WHERE task_id = ? AND to_path = ?')
    for (const { toPath } of execution.items.slice(0, 9)) {
      update.run(join(scanRoot, '申请与证明', '合同协议', basename(toPath)), task.id, toPath)
    }
    const { proposal } = await scanNew(service)
    assert.equal(proposal.targetPath, join(scanRoot, '文书档案', '合同协议', proposal.fileName))
    assert.match(proposal.reason, /按用途映射大类/)
    assert.equal(groupingCalls, 0)
  })

  it('同批七份具体大类与一份别名缺大类全部实际落入同一目录', async () => {
    const service = contracts((subdir) => subdir === '加工合同' ? otherTopic : documentTopic,
      (name) => name === '补类样本.txt' ? '加工合同' : '合同协议')
    await touch(scanRoot, '补类样本.txt', body)
    for (let index = 0; index < 7; index += 1) await touch(scanRoot, `同类样本-${index}.txt`, body)
    const { task, items } = await scan(service)
    assert.equal(items.length, 8)
    for (const { fileName, targetPath } of items) assert.equal(targetPath, join(scanRoot, documentTopic, '合同协议', fileName))
    assert.match(items.find(({ fileName }) => fileName === '补类样本.txt')!.reason, /按用途映射大类/)
    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: items.map(({ id }) => id) }]).applied, 8)
    assert.equal((await service.execute(task.id)).counts.success, 8)
    assert.equal((await readdir(join(scanRoot, documentTopic, '合同协议'))).length, 8)
    assert.equal(existsSync(join(scanRoot, '合同协议')), false)
  })

  it('四次记录全部撤销后不再提供主导大类', async () => {
    let topic = documentTopic
    const service = contracts(() => topic)
    const { task, execution } = await executeHistory(service, 4)
    assert.equal((await service.revert(task.id, { executionId: execution.executionId })).result, 'completed')
    topic = otherTopic
    const result = await scanNew(service)
    assert.equal(dominantTopicFor(db, result.task.id, scanRoot, '合同协议'), undefined)
    assert.doesNotMatch(result.proposal.reason, /沿用本目录历史大类/)
  })

  it('A 根的主导大类不影响 B 根', async () => {
    let topic = documentTopic
    const service = contracts(() => topic)
    await executeHistory(service, 4)
    topic = otherTopic
    const otherRoot = join(workDir, '第二授权根')
    const { task, proposal } = await scanNew(service, otherRoot)
    assert.equal(dominantTopicFor(db, task.id, otherRoot, '合同协议'), undefined)
    assert.equal(proposal.targetPath, join(otherRoot, documentTopic, '合同协议', proposal.fileName))
    assert.match(proposal.reason, /按用途映射大类/)
  })

  it('主导占比达到八成后，未映射小类也优先使用历史', async () => {
    let topic = documentTopic
    const leaf = '交付凭证'
    const service = contracts(() => topic, () => leaf)
    await executeHistory(service, 2)
    topic = '申请与证明'
    await executeHistory(service, 1, '其他大类')
    assert.equal(dominantTopicFor(db, 'next', scanRoot, leaf), undefined)
    topic = documentTopic
    await executeHistory(service, 2, '主导样本')
    assert.equal(dominantTopicFor(db, 'next', scanRoot, leaf), undefined)
    topic = '申请与证明'
    const { proposal } = await scanNew(service)
    assert.equal(proposal.targetPath, join(scanRoot, '申请与证明', '其他资料', proposal.fileName))
    assert.doesNotMatch(proposal.reason, /沿用本目录历史大类/)
  })

  it('同批合同别名采用同一映射，不向模型请求可能冲突的大类', async () => {
    const leaves = new Map([['材料甲.txt', '合同协议'], ['材料乙.txt', '加工合同'], ['材料丙.txt', '租赁合同']])
    for (const name of leaves.keys()) await touch(scanRoot, name, body)
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls += 1; return [] }, [], (name) => leaves.get(name)!)
    const { items } = await scan(service)
    assert.equal(groupingCalls, 0)
    assert.equal(items.length, 3)
    for (const { targetPath, fileName } of items) assert.equal(targetPath, join(scanRoot, documentTopic, '合同协议', fileName))
  })

  it('现存的同名两级目录阻止顶层落位，但不作为主导样本', async () => {
    await mkdir(join(scanRoot, documentTopic, '合同协议'), { recursive: true })
    const service = contracts(() => otherTopic)
    const { proposal } = await scanNew(service)
    assert.equal(proposal.targetPath, join(scanRoot, documentTopic, '合同协议', proposal.fileName))
    assert.doesNotMatch(proposal.reason, /沿用本目录历史大类/)
  })
})

describe('使用小类映射确定大类（FR-06）', () => {
  it('场馆往返只在附件说明中出现考试资料，不能据此默认勾选', async () => {
    const name = '场馆往返.txt'
    await touch(scanRoot, name, '场馆往返车费与签到表，附件另有考试资料。')
    const calls: ModelFilePayload[] = []
    const service = createService(async () => [], calls, () => '考试资料', ['场馆往返', '车费', '考试资料'],
      () => '交通费用记录')
    for (let scan = 0; scan < 2; scan += 1) {
      const task = await service.createTask({ rangeRoots: [scanRoot] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      assert.ok(proposal)
      assert.equal(proposal.targetPath, join(scanRoot, '未归类', name))
      assert.equal(proposal.topic, '未归类')
      assert.equal(proposal.confidenceTier, 'low')
      assert.deepEqual(proposal.keywords, ['场馆往返', '车费', '考试资料'])
      assert.equal(proposal.confidenceEvidence?.code, 'unsupported')
    }
    assert.equal(calls.length, 1)
  })

  it('缺少证据时沿用大类映射，排除旧兜底目录也不改变落点', async () => {
    const name = '场馆往返.txt'
    await touch(scanRoot, name, '场馆往返车费与签到表。')
    const service = createService(async () => [], [], () => '考试资料', [], () => '交通费用记录')
    const other = join(scanRoot, '其他资料')
    const task = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs: [join(other, '考试资料')] } })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '教学相关', '考试资料', name))
    assert.equal(proposal?.confidenceTier, 'medium')
    assert.equal(existsSync(other), false)
  })

  for (const [name, reason] of [
    ['杯壁的三组数.txt', '比较杯壁包裹材料对散热的影响'],
    ['浮球的两次变化.txt', '水中加盐对浮球位置的影响'],
    ['瓶口过水.md', '不同砂子的过水速度'],
    ['酵母半小时.md', '温度对产气速度的影响'],
  ] as const) {
    it(`「${name}」无本地用途模式时可按模型建议给中档`, async () => {
      await touch(scanRoot, name, reason)
      const service = createService(async () => [], [], () => '实验报告', [], () => reason)
      const task = await service.createTask({ rangeRoots: [scanRoot] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      assert.equal(proposal?.targetPath, join(scanRoot, '学术科研', '实验报告', name))
      assert.equal(proposal?.confidenceTier, 'medium')
      assert.equal(proposal?.confidenceEvidence?.code, 'modelPurpose')
    })
  }

  it('FR-06：文件名明确标明申请材料时在本地分类，不请求模型', async () => {
    await touch(scanRoot, '申请材料-共享工作室使用申请.txt', '登记使用人和用途。')
    const calls: ModelFilePayload[] = []
    const service = createService(async () => [], calls)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [item] = service.listProposals(task.id).items
    assert.equal(item?.confidenceEvidence?.source, 'fileName')
    assert.equal(item?.confidenceTier, 'medium')
    assert.equal(calls.length, 0)
  })

  for (const subdir of ['申请', '申请与证明'] as const) {
    it(`文件名缺少明确小类时，核验模型给出的「${subdir}」是否为具体用途`, async () => {
      const name = '共享工作室使用申请.txt'
      await touch(scanRoot, name, '登记使用人和用途。')
      const service = createService(async () => [], [], () => subdir, [], () => '记录工作室使用申请')
      const task = await service.createTask({ rangeRoots: [scanRoot] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      assert.equal(proposal?.targetPath, join(scanRoot, ...(subdir === '申请' ? ['申请与证明','申请材料'] : ['未归类']), name))
      assert.equal(proposal?.confidenceTier, subdir === '申请' ? 'medium' : 'low')
      assert.equal(proposal?.confidenceEvidence?.code, subdir === '申请' ? 'modelPurpose' : 'unsupported')
    })
  }

  const examples = [
    ['技术文档-xxx.txt', '系统与技术', '技术文档'],
    ['通知公告-xxx.md', '规章制度', '通知公告'],
  ] as const

  for (const [name, topic, leaf] of examples) {
    it(`关闭模型后${leaf}实际进入两级目录并且不提顶层`, async () => {
      await touch(scanRoot, name, leaf + '：本季度确认事项。')
      const service = new TaskService(db, fakePolicy())
      service.patchModelConfig({ mode: 'rules' })
      const task = await service.createTask({ rangeRoots: [scanRoot] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      assert.ok(proposal)
      assert.equal(proposal.targetPath, join(scanRoot, topic, leaf, name))
      assert.equal(proposal.confidenceTier, 'medium')
      assert.match(proposal.reason, /按用途映射大类/)
      assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [proposal.id] }]).applied, 1)
      assert.equal((await service.execute(task.id)).counts.success, 1)
      assert.equal(existsSync(proposal.targetPath), true)
      assert.equal(existsSync(join(scanRoot, leaf)), false)
    })
  }

  it('合同-xxx.pdf 命中同义词但正文不可读时集中复核', async () => {
    const name = '合同-xxx.pdf'
    await touch(scanRoot, name, '%PDF-1.4\n%%EOF')
    const leafCalls: ModelFilePayload[] = []
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls += 1; return [] }, leafCalls, () => '合同协议')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(leafCalls, [])
    assert.equal(groupingCalls, 0)
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '未归类', name))
    assert.deepEqual(proposal?.keywords, ['合同'])
    assert.equal(proposal?.confidenceTier, 'low')
    assert.match(proposal?.reason ?? '', /文件名包含「合同」.*正文不可用/)
  })

  it('模型小类使用组内别名时，另一组内词也可以支撑该小类', async () => {
    const name = '工作交接.txt'
    await touch(scanRoot, name, '请核对本周的会议纪要。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '文书档案', subdir: '讨论记录' }],
      [], () => '讨论记录', ['会议纪要'])
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '文书档案', '其他资料', name))
    assert.equal(proposal?.confidenceTier, 'medium')
    assert.deepEqual(proposal?.keywords, ['会议纪要'])
  })

  it('FR-08：同根同名且正文相同仅推理一次，两个来源均进入预览并触发目标冲突', async () => {
    const calls: ModelFilePayload[] = []
    const service = createService(async () => [], calls, () => calls.length === 1 ? '合同协议' : '服务协议')
    for (const path of ['第六批资料.txt', '子目录/第六批资料.txt']) {
      await touch(scanRoot, path, '设备巡检服务协议 双方约定巡检服务的交付范围和验收办法。')
    }
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const items = service.listProposals(task.id).items
    assert.equal(calls.length, 1)
    assert.equal(items.length, 2)
    assert.equal(items[0]?.targetPath, items[1]?.targetPath)
    assert.deepEqual(items.map(item => item.status).sort(), ['conflict', 'pending'])
  })

  it('年度工作报告由模型归纳大类，泛词仍进入未归类', async () => {
    const name = '年度工作报告.txt'
    await touch(scanRoot, name, '本年度已提交所有数据。')
    const requests: Parameters<GroupCategories>[0][] = []
    const service = createService(async (categories) => {
      requests.push(categories)
      return [{ categoryIndex: 1, topic: '文书档案', subdir: '报告' }]
    }, [], () => '报告')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(requests, [[{ subdir: '报告', count: 1 }]])
    assert.equal(service.listProposals(task.id).items[0]?.targetPath, join(scanRoot, '未归类', name))
  })

  it('两份章节 PDF 只有章节文件名且解析失败时集中复核', async () => {
    const names = ['第一节 文明图景.pdf', '第五节 近代转型.pdf']
    for (const name of names) await touch(scanRoot, name, '非空 PDF 夹具，无有效文字层。')
    const leafCalls: ModelFilePayload[] = []
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls++; return [] }, leafCalls)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 2)
    for (const { fileName, targetPath, confidenceTier, reason } of proposals) {
      assert.equal(targetPath, join(scanRoot, '未归类', fileName))
      assert.equal(confidenceTier, 'low')
      assert.match(reason, /正文不可用/)
    }
    assert.deepEqual(leafCalls, [])
    assert.equal(groupingCalls, 0)
  })

  it('整批都能映射时不发出任何模型请求', async () => {
    for (const [name, , leaf] of examples) await touch(scanRoot, name, leaf + '已确认相关事项。')
    let groupingCalls = 0
    const leafCalls: ModelFilePayload[] = []
    const service = createService(async () => { groupingCalls += 1; return [] }, leafCalls)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.equal(groupingCalls, 0)
    assert.equal(leafCalls.length, 0)
    const proposals = service.listProposals(task.id).items
    assert.deepEqual(proposals.map(({ targetPath }) => targetPath).sort(),
      examples.map(([name, topic, leaf]) => join(scanRoot, topic, leaf, name)).sort())
  })
})

describe('本机模型归纳目录树', () => {
  it('D-01：模型确定合同用途后仍展示可定位的本地原文', async () => {
    const files = new Map([
      ['材料甲.txt', '服务协议'],
      ['材料乙.txt', '巡检服务协议'],
    ])
    for (const [name] of files) await touch(scanRoot, name, '服务范围见正文。'.repeat(75) + '\n双方约定按周巡检。')
    const calls: ModelFilePayload[] = []
    let groupingCalls = 0
    const service = createService(async () => {
      groupingCalls++
      return []
    }, calls, () => '合同协议')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    for (const item of service.listProposals(task.id).items) {
      assert.equal(item.targetPath, join(scanRoot, '文书档案', '合同协议', item.fileName))
      assert.equal(item.confidenceTier, 'medium')
      assert.equal(item.confidenceEvidence?.code, 'modelPurpose')
      assert.ok(item.confidenceEvidence?.excerpts.some(quote => quote.text === '双方约定'))
      assert.doesNotMatch(item.reason, /模型建议的新目录/)
    }
    assert.deepEqual(new Set(calls.map(file => file.fileName)), new Set(files.keys()))
    assert.equal(groupingCalls, 0, '已归一的合同小类无需模型归纳大类')
  })

  it('FR-06：无合同正文时不强行收拢，正文支持的自拟小类仍可使用', async () => {
    await touch(scanRoot, '材料甲.txt', '设备每晚自动上线，日志存放在工作目录。')
    await touch(scanRoot, '材料乙.txt', '本文件为接口巡检清单。')
    const service = createService(async categories => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '系统与技术', subdir,
    })), [], name => name === '材料甲.txt' ? '服务协议' : '接口巡检清单')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const rows = new Map(service.listProposals(task.id).items.map(item => [item.fileName, item]))
    assert.equal(rows.get('材料甲.txt')?.targetPath, join(scanRoot, '系统与技术', '其他资料', '材料甲.txt'))
    assert.equal(rows.get('材料甲.txt')?.confidenceTier, 'medium')
    assert.equal(rows.get('材料乙.txt')?.targetPath, join(scanRoot, '系统与技术', '其他资料', '材料乙.txt'))
    assert.equal(rows.get('材料乙.txt')?.confidenceTier, 'medium')
  })

  it('D-01：归纳改动小类后按最终小类重新核验，最终小类有正文支持才保留中档', async () => {
    await touch(scanRoot, '材料甲.md', '本文件为工作成果。本文件为笔记。')
    await touch(scanRoot, '材料乙.md', '本文件为笔记。本文件为资料汇编。')
    const grouped: string[] = []
    const service = createService(async categories => categories.map(({ subdir }, index) => {
      grouped.push(subdir)
      return { categoryIndex: index + 1, topic: '办公与项目', subdir: '工作成果' }
    }), [], () => '阶段笔记')
    const local = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, local.id)).status, 'completed')
    assert.deepEqual(new Set(grouped), new Set(['阶段笔记']))
    const localRows = new Map(service.listProposals(local.id).items.map(item => [item.fileName, item]))
    const supported = localRows.get('材料甲.md')!
    assert.equal(supported.targetPath, join(scanRoot, '办公与项目', '工作成果', '材料甲.md'))
    assert.equal(supported.confidenceTier, 'medium')
    assert.equal(supported.confidenceEvidence?.code, 'limitedBody')
    assert.match(supported.confidenceEvidence!.ruleReason, /按最终小类「工作成果」核验/)
    const unsupported = localRows.get('材料乙.md')!
    assert.equal(unsupported.targetPath, join(scanRoot, '未归类', '材料乙.md'))
    assert.equal(unsupported.confidenceTier, 'low')
    assert.equal(unsupported.confidenceEvidence?.code, 'unsupported')

    service.patchModelConfig({ mode: 'rules' })
    const rules = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, rules.id)).status, 'completed')
    const ruleRows = new Map(service.listProposals(rules.id).items.map(item => [item.fileName, item]))
    assert.ok([...ruleRows.values()].every(item => item.confidenceTier === 'low'))
  })
  it('具体大类优先采用两级目录，组合目标被排除时回落到大类下的其他资料', async () => {
    const name = '设备采购合同.txt'
    await touch(scanRoot, name, '双方确认设备数量、交付日期和验收流程。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '文书档案', subdir: '合同协议' }])
    const categoryDir = join(scanRoot, '文书档案')
    const nested = join(categoryDir, '合同协议')

    const first = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, first.id)).status, 'completed')
    assert.equal(service.listProposals(first.id).items[0]?.targetPath, join(nested, name))

    const second = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs: [nested] } })
    assert.equal((await scanAndWait(service, second.id)).status, 'completed')
    const [proposal] = service.listProposals(second.id).items
    assert.equal(proposal?.targetPath, join(categoryDir, '其他资料', name))
    assert.equal(proposal?.topic, '文书档案')
  })

  it('笔记归入教学相关，拒绝白名单外大类', async () => {
    const name = '现场笔记.txt'
    await touch(scanRoot, name, '采购双方约定交货日期和验收流程。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '临时主题', subdir: '笔记' }])
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '教学相关', '笔记', name))
    assert.equal(proposal?.topic, '教学相关')
    assert.match(proposal?.reason ?? '', /按用途映射大类.*待用户确认/)
  })

  it('白名单外大类下的自造用途保留在兜底目录内', async () => {
    const name = '周四整理.txt'
    await touch(scanRoot, name, '张岚已清点入库物品，周四移交备用钥匙。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '临时主题', subdir: '物品盘点' }], [], () => '物品盘点')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '其他资料', name))
    assert.equal(proposal?.topic, '其他资料')
    assert.match(proposal?.reason ?? '', /未分大类.*待用户确认/)
  })

  it('泛词与短叶子强制低档，执行时归入未归类并忽略字母大小写', async () => {
    assert.equal(isBroadCategoryLeaf('Project DOCUMENT'), true)
    assert.equal(isBroadCategoryLeaf('Project document'), true)
    const cases = [
      { name: '周四整理.txt', leaf: '记录', topic: '其他资料' },
      { name: '甲方交接.txt', leaf: 'Project DOCUMENT', topic: '文书档案' },
      { name: '乙方交接.txt', leaf: 'Project document', topic: '文书档案' },
      { name: '周五明细.txt', leaf: '汇总', topic: '文书档案' },
    ]
    for (const { name } of cases) await touch(scanRoot, name, '现场核对箱数，收货人到齐后一起签收。')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: cases.find(({ leaf }) => leaf === subdir)!.topic, subdir,
    })), [], (name) => cases.find((item) => item.name === name)!.leaf)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    for (const { name } of cases) {
      const proposal = proposals.find(({ fileName }) => fileName === name)
      assert.equal(proposal?.targetPath, join(scanRoot, '未归类', name))
      assert.equal(proposal?.confidenceTier, 'low')
      assert.match(proposal?.reason ?? '', /用途名过于宽泛，需复核/)
    }
    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map(({ id }) => id) }]).applied, cases.length)
    assert.equal((await service.execute(task.id)).counts.success, cases.length)
    assert.ok((await readdir(join(scanRoot, '未归类'), { withFileTypes: true })).every((entry) => entry.isFile()))
  })

  for (const [leaf, broad] of [
    ['记录', true], ['安排', true], ['材料', true], ['安排记录', true], ['附件记录', true], ['XX相关', true],
    ['工作记录', false], ['工作安排', false], ['申请材料', false], ['设备管理', false], ['巡检记录', false],
  ] as const) {
    it(`「${leaf}」按用途限定语决定目录与置信档`, async () => {
      const name = '本周交接.txt'
      const topic = leaf === '申请材料' ? '申请与证明' : '文书档案'
      await touch(scanRoot, name, `本次文件用于${leaf}，请查阅。`)
      const service = createService(async () => [{ categoryIndex: 1, topic, subdir: leaf }], [], () => leaf)
      const task = await service.createTask({ rangeRoots: [scanRoot] })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      const parent = leaf === '材料' ? '未归类' : topic
      const directory = broad ? join(scanRoot, '未归类') : join(scanRoot, parent, leaf === '申请材料' ? leaf : '其他资料')
      assert.ok(proposal)
      assert.equal(proposal.targetPath, join(directory, name))
      assert.equal(proposal.confidenceTier, broad ? 'low' : 'medium')
      assert.equal(proposal.reason.includes('用途名过于宽泛，需复核'), broad)
      assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [proposal.id] }]).applied, 1)
      assert.equal((await service.execute(task.id)).counts.success, 1)
      assert.ok(existsSync(join(directory, name)))
      if (broad) assert.ok(!existsSync(join(directory, leaf)))
    })
  }

  it('预设会议纪要、教学管理与两字作业均可保留叶子', async () => {
    const samples = [['会议纪要-周会.txt', '会议纪要', '办公与项目'], ['教学大纲.txt', '教学管理', '教学相关'], ['课程作业-甲.txt', '作业', '教学相关']]
    for (const [name] of samples) await touch(scanRoot, name!, name!.replace('.txt', '') + '的具体安排。')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '其他资料', subdir,
    })))
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    for (const [name, leaf, topic] of samples) {
      const proposal = proposals.find(({ fileName }) => fileName === name)
      assert.equal(proposal?.targetPath, join(scanRoot, topic!, leaf!, name!))
      assert.doesNotMatch(proposal?.reason ?? '', /用途名过于宽泛/)
    }
  })

  it('五组模型小类归一后映射大类，实际执行合并到同一规范目录', async () => {
    const groups = [
      { leaf: '合同协议', topic: '文书档案', aliases: ['合同', '加工合同', '租赁合同', '借用协议', '使用协议', '代售协议', '定制协议', '拍摄协议', '配送协议', '运输协议', '巡检协议', '借展确认'] },
      { leaf: '票据', topic: '财务与税务', aliases: ['票据报销', '报销单', '交通票据', '费用记录', '支出记录'] },
      { leaf: '课件', topic: '教学相关', aliases: ['教学课件', '教学文档', '教学材料'] },
      { leaf: '会议纪要', topic: '办公与项目', aliases: ['会议记录', '会议议程'] },
      { leaf: '实验报告', topic: '学术科研', aliases: ['实验记录'] },
    ]
    const files = new Map<string, { input: string; leaf: string; topic: string }>()
    for (const { leaf, topic, aliases } of groups) {
      assert.ok(CLASSIFICATION_SUBDIRS.has(leaf))
      const inputs = [...Array.from({ length: leaf === '课件' ? 8 : 1 }, () => leaf), ...aliases]
      for (const input of inputs) {
        assert.equal(canonicalLeaf(input), leaf)
        const name = `待整理资料-${files.size + 1}.txt`
        files.set(name, { input, leaf, topic })
        await touch(scanRoot, name, '双方已经核对文件中所列的用途与交付日期。')
      }
    }
    const before = await snapshotTree(scanRoot)
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls += 1; return [] }, [], (name) => files.get(name)!.input)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.equal(groupingCalls, 0)
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, files.size)
    for (const { fileName, targetPath, confidenceTier, reason } of proposals) {
      const { leaf, topic } = files.get(fileName)!
      assert.equal(targetPath, join(scanRoot, topic, leaf, fileName))
      assert.equal(confidenceTier, 'medium')
      assert.doesNotMatch(reason, /用途名过于宽泛|模型建议的新目录/)
    }
    assert.deepEqual(await snapshotTree(scanRoot), before)

    const confirmation = service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map(({ id }) => id) }])
    assert.equal(confirmation.applied, files.size)
    assert.equal((await service.execute(task.id)).counts.success, files.size)
    for (const { topic, leaf, aliases } of groups) {
      const names = [...files].filter(([, file]) => file.leaf === leaf).map(([name]) => name)
      assert.deepEqual((await readdir(join(scanRoot, topic, leaf))).sort(), names.sort())
      assert.ok(aliases.every((alias) => !existsSync(join(scanRoot, topic, alias))))
    }
  })

  it('课程作业和作业提交归一到教学相关的作业，不另造小类或错误大类', async () => {
    const files = new Map([['下周三前.md', '作业提交'], ['下次课前上传.txt', '课程作业']])
    for (const [name, text] of [['下周三前.md', '请在下周三前提交改写稿与自评。'], ['下次课前上传.txt', '请在下次课前把作业上传。']] as const) {
      await touch(scanRoot, name, text)
    }
    let groupingCalls = 0
    const service = createService(async () => { groupingCalls += 1; return [] }, [], (name) => files.get(name)!)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.equal(groupingCalls, 0, '已知用途不应再请求模型归纳大类')
    for (const [name] of files) {
      const proposal = service.listProposals(task.id).items.find(({ fileName }) => fileName === name)
      assert.equal(proposal?.targetPath, join(scanRoot, '教学相关', '作业', name))
      assert.equal(proposal?.confidenceTier, 'medium')
      assert.ok(!existsSync(join(scanRoot, '办公与项目')))
    }
  })

  it('归纳返回的别名先归一再校验目录，规范叶子被排除时回落到大类', async () => {
    const name = '周四交接.txt'
    await touch(scanRoot, name, '双方逐项核对了交接内容。')
    const parent = join(scanRoot, '教学相关')
    const leaf = join(parent, '课件')
    const service = createService(async () => [{ categoryIndex: 1, topic: '教学相关', subdir: '教学材料' }])
    for (const [dirs, target] of [[[], leaf], [[leaf], join(parent, '其他资料')]] as const) {
      const task = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs: [...dirs] } })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const [proposal] = service.listProposals(task.id).items
      assert.equal(proposal?.targetPath, join(scanRoot, '未归类', name))
      assert.equal(proposal?.confidenceEvidence?.suggestedDirectory, target)
      assert.doesNotMatch(proposal?.reason ?? '', /用途名过于宽泛/)
    }
  })

  it('旧版缓存中的泛词别名在复测时归一并复用', async () => {
    const name = '周四交接.txt'
    await touch(scanRoot, name, '双方逐项核对了交接内容。')
    const leafCalls: ModelFilePayload[] = []
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '文书档案', subdir,
    })), leafCalls, () => '会议记录')
    const first = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, first.id)).status, 'completed')
    assert.equal(leafCalls.length, 1)
    const { changes } = db.prepare(`
      UPDATE model_cache SET payload = json_set(payload, '$.subdir', '会议记录', '$.topic', '会议记录',
        '$.reason', '模型建议：交接会议记录；模型建议的新目录，待用户确认')
    `).run()
    assert.equal(changes, 1)

    const second = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, second.id)).status, 'completed')
    assert.equal(leafCalls.length, 1)
    const [proposal] = service.listProposals(second.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '办公与项目', '会议纪要', name))
    assert.doesNotMatch(proposal?.reason ?? '', /用途名过于宽泛|模型建议的新目录/)
  })

  it('目录合并不会生成两字泛词前缀', async () => {
    const leaves = ['采样读数', '采样换算', '采样器材']
    for (const leaf of leaves) await touch(scanRoot, `${leaf}.txt`, '记录了本次读数与换算过程。')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '学术科研', subdir,
    })), [], (name) => name.replace(/\.txt$/, ''))
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(service.listProposals(task.id).items.map(({ targetPath }) => targetPath).sort(),
      leaves.map((leaf) => join(scanRoot, '学术科研', '其他资料', `${leaf}.txt`)).sort())
  })

  it('未归类和兜底同名叶子直接使用未归类目录', async () => {
    assert.ok(FOLDED_PRESET_SUBDIRS.has('未归类'))
    assert.equal(canonicalLeaf('未归类'), '未归类')
    assert.equal(canonicalLeaf(null), null)
    assert.equal(canonicalLeaf('技术文档'), '技术文档')
    assert.equal(isBroadCategoryLeaf('技术文档'), false)
    assert.equal(isBroadCategoryLeaf('接口文档'), false)
    const names = ['测量结果.txt', '现场笔记.txt']
    for (const name of names) await touch(scanRoot, name, '双方已核对资料。')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '其他资料', subdir: subdir === '测量结果' ? '未归类' : '其他资料',
    })))
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    assert.deepEqual(proposals.map(({ targetPath }) => targetPath).sort(), names.map((name) => name.includes('笔记') ? join(scanRoot, '教学相关', '笔记', name) : join(scanRoot, '未归类', name)).sort())
    assert.equal(proposals.find(p => p.fileName.includes('笔记'))?.topic, '教学相关')
  })

  it('顶层同名排除不阻止教学相关下的笔记', async () => {
    const name = '现场笔记.txt'
    await touch(scanRoot, name, '采购双方约定交货日期和验收流程。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '其他资料', subdir: '笔记' }])
    const task = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs: [join(scanRoot, '笔记')] } })
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.stats.failed, 0)
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '教学相关', '笔记', name))
    assert.equal(proposal?.topic, '教学相关')
  })

  it('已执行的预设笔记在第二次扫描时整支跳过', async () => {
    const firstName = '现场笔记.txt'
    const nextName = '设备笔记.txt'
    await touch(scanRoot, firstName, '采购双方已核对供货明细。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '其他资料', subdir: '笔记' }])
    const first = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, first.id)).status, 'completed')
    const [proposal] = service.listProposals(first.id).items
    assert.ok(proposal)
    assert.equal(service.patchProposals(first.id, [{ op: 'confirm', proposalIds: [proposal.id] }]).applied, 1)
    assert.equal((await service.execute(first.id)).counts.success, 1)

    const categoryDir = join(scanRoot, '教学相关')
    assert.deepEqual(deriveCategoryRoots(db, [scanRoot]), [categoryDir])
    await touch(categoryDir, join('内层', nextName), '此文件在历史分类目录内。')
    await touch(scanRoot, nextName, '双方正在核对本次交货安排。')
    const second = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, second.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /已跳过 1 个已分类目录/)
    assert.deepEqual(service.listProposals(second.id).items.map(({ fromPath, targetPath }) => [fromPath, targetPath]), [
      [join(scanRoot, nextName), join(categoryDir, '笔记', nextName)],
    ])
  })

  it('模型依靠当前正文获得中档，历史关键词不能提升到高档', async () => {
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '系统与技术', subdir,
    })), [], (fileName) => fileName === '巡检说明.txt' ? '故障巡检' : '发布步骤',
    ['灰度切换', '灰度', '回滚验证', '告警阈值', '未出现的关键词'])
    const otherRoot = await makeTempDir('folio-tree-unconfirmed-')
    try {
      await touch(scanRoot, '首份说明.txt', '首先完成灰度切换，然后进行回滚验证。')
      await touch(scanRoot, '巡检说明.txt', '按告警阈值进行处置。')
      const first = await service.createTask({ rangeRoots: [scanRoot] })
      assert.equal((await scanAndWait(service, first.id)).status, 'completed')
      const initial = service.listProposals(first.id).items
      assert.deepEqual(initial.map(({ confidenceTier }) => confidenceTier), ['medium', 'medium'])
      assert.equal(service.patchProposals(first.id, [{ op: 'confirm', proposalIds: initial.map(({ id }) => id) }]).applied, 2)
      assert.deepEqual((await service.execute(first.id)).items.map(({ result }) => result), ['success', 'success'])

      const content = '灰度切换全部完成，回滚验证已通过。'
      await touch(scanRoot, '证据齐全.txt', content)
      await touch(scanRoot, '仅一个命中.txt', '灰度切换已完成，暂未复核。')
      await touch(scanRoot, '已有规则冲突.txt', `${content} 附有作业要求和文献来源。`)
      await touch(scanRoot, '历史证据冲突.txt', `${content} 定期检查告警阈值。`)
      await touch(otherRoot, '其他范围.txt', content)
      for (let index = 0; index < 2; index += 1) {
        const task = await service.createTask({ rangeRoots: [scanRoot, otherRoot] })
        assert.equal((await scanAndWait(service, task.id)).status, 'completed')
        const listed = new Map(service.listProposals(task.id).items.map((proposal) => [proposal.fileName, proposal]))
        const verified = listed.get('证据齐全.txt')
        assert.equal(verified?.targetPath, join(scanRoot, '系统与技术', '其他资料', '证据齐全.txt'))
        assert.equal(verified?.confidenceTier, 'medium')
        assert.deepEqual(verified?.keywords, ['灰度切换', '灰度', '回滚验证'])
        assert.equal(verified?.confidenceEvidence?.code, 'modelPurpose')
        assert.equal(listed.get('仅一个命中.txt')?.confidenceTier, 'medium')
        assert.equal(listed.get('已有规则冲突.txt')?.confidenceTier, 'medium')
        assert.equal(listed.get('历史证据冲突.txt')?.confidenceTier, 'medium')
        assert.equal(listed.get('其他范围.txt')?.confidenceTier, 'medium')
      }
    } finally {
      await cleanup(otherRoot)
    }
  })

  it('只提交类别与数量，预览保留叶子分类依据，确认后按两层目录移动并可撤销', async () => {
    const reportName = '实验报告.txt'
    const reportContent = '测量过程已有结果和结论'
    await touch(scanRoot, reportName, reportContent)
    await touch(scanRoot, '补充实验报告.txt', '完成了第二组数据测量')
    await touch(scanRoot, '部署说明.txt', '发布前安排灰度，失败时回到前一版本')
    await touch(scanRoot, '资料未定.txt', '多条零散线索，原文用途不明')
    const before = await snapshotTree(scanRoot)
    const leafCalls: ModelFilePayload[] = []
    const groupingCalls: Parameters<GroupCategories>[0][] = []
    const service = createService(async (categories) => {
      groupingCalls.push(categories)
      return categories.map(({ subdir }, index) => ({
        categoryIndex: index + 1,
        topic: '系统与技术',
        subdir: '上线指引',
      }))
    }, leafCalls)

    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.deepEqual(await snapshotTree(scanRoot), before)
    assert.deepEqual(leafCalls.map(({ fileName }) => fileName).sort(), ['部署说明.txt', '资料未定.txt'].sort())
    assert.equal(groupingCalls.length, 1)
    assert.deepEqual(groupingCalls[0], [{ subdir: '发布步骤', count: 1 }])

    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 4)
    const report = proposals.find(({ fileName }) => fileName === reportName)!
    assert.equal(report.topic, '学术科研')
    assert.equal(report.targetPath, join(scanRoot, '学术科研', '实验报告', reportName))
    assert.equal(report.confidenceTier, 'high')
    assert.equal(report.confidenceEvidence?.code, 'nameAndBody')
    assert.equal(report.status, 'pending')
    assert.ok(report.keywords.includes('实验'), '目录归纳后应保留规则证据')
    const deployment = proposals.find(({ fileName }) => fileName === '部署说明.txt')!
    assert.equal(deployment.targetPath, join(scanRoot, '未归类', deployment.fileName))
    assert.equal(deployment.confidenceEvidence?.suggestedDirectory, join(scanRoot, '系统与技术', '其他资料'))
    const editedDir = join(scanRoot, '系统与技术', '部署文档')
    assert.equal(service.patchProposals(task.id, [{ op: 'setTarget', proposalIds: [deployment.id], targetPath: editedDir }]).applied, 1)
    assert.equal(service.listProposals(task.id).items.find(({ id }) => id === deployment.id)?.targetPath,
      join(editedDir, deployment.fileName))
    assert.deepEqual(await snapshotTree(scanRoot), before)
    const review = proposals.find(({ fileName }) => fileName === '资料未定.txt')!
    assert.equal(review.targetPath, join(scanRoot, '未归类', review.fileName))
    assert.equal(review.confidenceTier, 'low')

    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [report.id] }]).applied, 1)
    const execution = await service.execute(task.id)
    assert.equal(execution.status, 'completed')
    assert.equal(execution.items.length, 1)
    assert.equal(await readFile(report.targetPath, 'utf8'), reportContent)
    assert.equal(existsSync(report.fromPath), false)
    assert.deepEqual(service.listJournal(task.id).items.filter(({ toPath }) => toPath === report.targetPath)
      .map(({ state }) => state), ['prepare', 'applied', 'committed'])

    const revert = await service.revert(task.id, { executionId: execution.executionId })
    assert.equal(revert.result, 'completed')
    assert.equal(revert.items[0]?.result, 'reverted')
    assert.equal(await readFile(report.fromPath, 'utf8'), reportContent)
    assert.equal(existsSync(report.targetPath), false)
  })

  it('复用同一文件的用途缓存，每个任务仍按本批文件决定大类', async () => {
    const otherRoot = await makeTempDir('folio-tree-other-')
    try {
      const fileName = '部署说明.txt'
      const content = '发布前安排灰度，失败时回到前一版本'
      await touch(scanRoot, fileName, content)
      await touch(scanRoot, '测量结果.txt', '测量过程已有结果和结论')
      await touch(otherRoot, fileName, content)
      await touch(otherRoot, '进货笔记.txt', '笔记摘要，采购双方确认交货期限')
      const leafCalls: ModelFilePayload[] = []
      const service = createService(async (categories) => {
        const topic = categories.some(({ subdir }) => subdir === '测量结果') ? '教学相关' : '文书档案'
        return categories.map(({ subdir }, index) => ({ categoryIndex: index + 1, topic, subdir }))
      }, leafCalls)

      for (const [root, topic] of [[scanRoot, '教学相关'], [otherRoot, '文书档案']] as const) {
        const task = await service.createTask({ rangeRoots: [root] })
        assert.equal((await scanAndWait(service, task.id)).status, 'completed')
        const suggestion = service.listProposals(task.id).items.find((item) => item.fileName === fileName)
        assert.equal(suggestion?.topic, topic)
        assert.equal(suggestion?.targetPath, join(root, topic, '其他资料', fileName))
      }
      assert.equal(leafCalls.filter(({ fileName: name }) => name === fileName).length, 1, '目录主题不应改写或使文件用途缓存失效')
    } finally {
      await cleanup(otherRoot)
    }
  })

  it('用途类别超过一批时，后续批次可以复用本次任务已经生成的主题', async () => {
    const names = Array.from({ length: 21 }, (_, index) => `归档${String.fromCharCode(65 + index)}.txt`)
    for (const name of names) await touch(scanRoot, name, '本期活动的原始信息')
    const pages: Array<{ size: number; knownTopics: string[] }> = []
    const service = createService(async (categories, knownTopics) => {
      pages.push({ size: categories.length, knownTopics })
      const topic = knownTopics[0] ?? '文书档案'
      return categories.map(({ subdir }, index) => ({ categoryIndex: index + 1, topic, subdir }))
    }, [], (fileName) => fileName.replace(/\.txt$/, ''))

    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(pages, [{ size: 20, knownTopics: [] }, { size: 1, knownTopics: ['文书档案'] }])
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 21)
    for (const { fileName, targetPath, topic } of proposals) {
      assert.equal(topic, '文书档案')
      assert.equal(targetPath, join(scanRoot, '文书档案', '其他资料', fileName))
    }
  })

  it('主题和用途同名时保留有区分度的原用途，避免生成重复层级', async () => {
    await touch(scanRoot, '测量结果.txt', '测量过程已有结果和结论')
    await touch(scanRoot, '现场笔记.txt', '笔记摘要，采购双方确认交货期限')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => {
      const topic = subdir === '测量结果' ? '学术科研' : subdir
      return { categoryIndex: index + 1, topic, subdir: topic }
    }))
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    const targets = proposals.map(({ targetPath }) => targetPath).sort()
    assert.deepEqual(targets, [
      join(scanRoot, '学术科研', '其他资料', '测量结果.txt'),
      join(scanRoot, '教学相关', '笔记', '现场笔记.txt'),
    ].sort())
    assert.equal(proposals.find(({ fileName }) => fileName === '现场笔记.txt')?.topic, '教学相关')
  })

  it('白名单外的大类保留可信用途作为一级目录，并沿用兜底主题', async () => {
    const name = '项目周会笔记.txt'
    await touch(scanRoot, name, '笔记摘要，值班主管确认人员分工并安排下一次复核。')
    const service = createService(async ([category]) => [{ categoryIndex: 1, topic: '行政协调', subdir: category!.subdir }])
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '教学相关', '笔记', name))
    assert.equal(proposal?.topic, '教学相关')
    assert.equal(proposal?.confidenceTier, 'medium')
    assert.match(proposal?.reason ?? '', /按用途映射大类.*待用户确认/)
  })

  it('模型未归纳出大类时笔记仍按固定归属分类', async () => {
    const name = '写景笔记.txt'
    await touch(scanRoot, name, '笔记摘要，内容按观察顺序分三节讲解。')
    const service = createService(async () => [])
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '教学相关', '笔记', name))
    assert.equal(proposal?.topic, '教学相关')
    assert.equal(proposal?.confidenceTier, 'medium')
    assert.match(proposal?.reason ?? '', /按用途映射大类.*待用户确认/)
  })

  it('文件名未标明用途的公告仅在正文提到作业时交给模型复核，文件名明确的作业仍走规则', async () => {
    const notice = '内部通道封闭.md'
    const homework = '课程作业-路由配置.txt'
    await touch(scanRoot, notice, '西侧通道因吊装作业临时封闭，请访客绕行北门。')
    await touch(scanRoot, homework, '请按规定时间提交作业配置图。')
    const modelInputs: ModelFilePayload[] = []
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: subdir === '作业' ? '教学相关' : '规章制度', subdir,
    })), modelInputs, () => '通行告示')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(modelInputs.map(({ fileName }) => fileName), [notice])
    const targets = new Map(service.listProposals(task.id).items.map(({ fileName, targetPath }) => [fileName, targetPath]))
    assert.equal(targets.get(notice), join(scanRoot, '规章制度', '其他资料', notice))
    assert.equal(targets.get(homework), join(scanRoot, '教学相关', '作业', homework))
  })

  it('兜底落位拒绝空的、保留名和实际被排除的叶子路径', async () => {
    const leaves = new Map([['笔记', ''], ['测量结果', '未归类'], ['出版图书', '其他资料'], ['交付凭证', '禁用用途']])
    const documents = [...leaves.keys()].map((leaf) => `${leaf}.txt`)
    for (const name of documents) await touch(scanRoot, name, name === '笔记.txt' ? '笔记摘要。' : '此处记录已核查的具体事项。')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '未归类', subdir: leaves.get(subdir)!,
    })), [], (fileName) => fileName.replace(/\.txt$/, ''))
    const nested = join(scanRoot, '其他资料')
    for (const nestedExcluded of [false, true]) {
      const dirs = [join(scanRoot, '禁用用途')]
      if (nestedExcluded) dirs.push(nested)
      const task = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs } })
      assert.equal((await scanAndWait(service, task.id)).status, 'completed')
      const proposals = service.listProposals(task.id).items
      assert.deepEqual(proposals.map(({ targetPath }) => targetPath).sort(),
        documents.map(name => name === '笔记.txt' ? join(scanRoot, '教学相关', '笔记', name) : join(scanRoot, '未归类', name)).sort())
      assert.ok(proposals.filter(item => item.fileName !== '笔记.txt').every(item => item.topic === '未归类' && item.confidenceTier === 'low'))
      const suggestion = proposals.find(item => item.fileName === '交付凭证.txt')?.confidenceEvidence?.suggestedDirectory
      assert.equal(suggestion, nestedExcluded ? undefined : nested)
    }
  })

  it('只有大类且用途无法核验时集中复核', async () => {
    const name = '工作安排.txt'
    await touch(scanRoot, name, '整理不同阶段的量化观察和整理方法。')
    const service = createService(async () => [{ categoryIndex: 1, topic: '学术科研', subdir: '学术科研' }], [], () => '学术科研')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const [proposal] = service.listProposals(task.id).items
    assert.equal(proposal?.targetPath, join(scanRoot, '未归类', name))
    assert.equal(proposal?.topic, '未归类')
  })

  it('有用途的兜底叶子执行后，第二次扫描跳过其他资料整支', async () => {
    await touch(scanRoot, '首轮笔记.txt', '参会者确认下周的值守与交接安排。')
    const service = createService(async () => [])
    const first = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, first.id)).status, 'completed')
    const [proposal] = service.listProposals(first.id).items
    assert.ok(proposal)
    assert.equal(service.patchProposals(first.id, [{ op: 'confirm', proposalIds: [proposal.id] }]).applied, 1)
    assert.equal((await service.execute(first.id)).counts.success, 1)
    const categoryDir = join(scanRoot, '教学相关')
    assert.deepEqual(deriveCategoryRoots(db, [scanRoot]), [categoryDir])

    await touch(categoryDir, '内层/不应再次扫描笔记.txt', '参会者核对今日事项。')
    await touch(scanRoot, '次轮笔记.txt', '值守人已确认下周时间。')
    const second = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, second.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /已跳过 1 个已分类目录/)
    assert.deepEqual(service.listProposals(second.id).items.map(({ fileName }) => fileName), ['次轮笔记.txt'])
  })

  it('执行后未归类只含文件，空白材料不会交给模型起用途名', async () => {
    await touch(scanRoot, '空文件.txt', '')
    await touch(scanRoot, '只有空白.txt', ' \n ')
    await touch(scanRoot, '门厅交付.txt', '现场逐件核对钥匙与器具，签收后移交值班员。')
    const leafCalls: ModelFilePayload[] = []
    const service = createService(async () => [{ categoryIndex: 1, topic: '未归类', subdir: '器具交付' }],
      leafCalls, () => '器具交付')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    assert.deepEqual(leafCalls.map(({ fileName }) => fileName), ['门厅交付.txt'])
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.find(({ fileName }) => fileName === '门厅交付.txt')?.targetPath,
      join(scanRoot, '其他资料', '门厅交付.txt'))
    assert.equal(service.patchProposals(task.id, [{ op: 'confirm', proposalIds: proposals.map(({ id }) => id) }]).applied, 3)
    assert.equal((await service.execute(task.id)).counts.success, 3)
    const unknown = await readdir(join(scanRoot, '未归类'), { withFileTypes: true })
    assert.ok(unknown.every((entry) => entry.isFile()))
    assert.deepEqual(unknown.map(({ name }) => name).sort(), ['空文件.txt', '只有空白.txt'].sort())
  })

  it('表外实验用途按大类兜底并遵守目标排除', async () => {
    const experiments = ['测量方案', '测量方案模板-01', '测量方案模板-02', '测量任务书', '测量数据处理', '测量指导书']
    for (const name of [...experiments, '课件']) await touch(scanRoot, `${name}.txt`, name === '课件' ? '教学课件。' : '示例文件内容。')
    let experimentalTopic = '教学相关'
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: subdir === '课件' ? '教学相关' : experimentalTopic,
      subdir: subdir === '课件' ? subdir : subdir === '测量方案' ? '实测方案' : `实测方案${subdir}`,
    })), [], (fileName) => fileName.replace(/(?:-\d+)?\.txt$/, ''))

    const compactedDir = join(scanRoot, '教学相关', '其他资料')
    const before = await snapshotTree(scanRoot)
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 7)
    for (const { targetPath, fileName, reason, confidenceEvidence } of proposals) {
      if (fileName === '课件.txt') {
        assert.equal(targetPath, join(scanRoot, '教学相关', '课件', fileName))
      } else {
        assert.equal(targetPath, join(scanRoot, '未归类', fileName))
        assert.equal(confidenceEvidence?.suggestedDirectory, compactedDir)
        assert.match(reason, /其他资料/)
      }
    }
    assert.deepEqual(await snapshotTree(scanRoot), before)

    experimentalTopic = '学术科研'
    const matchingParent = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, matchingParent.id)).status, 'completed')
    const matchingReport = service.listProposals(matchingParent.id).items.find(({ fileName }) => fileName === '测量方案.txt')
    assert.equal(matchingReport?.confidenceEvidence?.suggestedDirectory, join(scanRoot, '学术科研', '其他资料'))
    experimentalTopic = '教学相关'

    const excluded = await service.createTask({ rangeRoots: [scanRoot], exclusions: { dirs: [compactedDir] } })
    assert.equal((await scanAndWait(service, excluded.id)).status, 'completed')
    const originalLesson = service.listProposals(excluded.id).items.find(({ fileName }) => fileName === '测量任务书.txt')
    assert.equal(originalLesson?.confidenceEvidence?.suggestedDirectory, join(scanRoot, '其他资料'))

    await touch(scanRoot, '测量方案-03.txt', '示例文件内容。')
    await touch(scanRoot, '测量方案-04.txt', '示例文件内容。')
    const larger = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, larger.id)).status, 'completed')
    const largerLesson = service.listProposals(larger.id).items.find(({ fileName }) => fileName === '测量任务书.txt')
    assert.equal(largerLesson?.confidenceEvidence?.suggestedDirectory, join(scanRoot, '教学相关', '其他资料'))
  })

  it('编号相近的模型用途不能扩展目录', async () => {
    const leaves = ['实验任务1', '实验任务2', '实验任务3']
    for (const leaf of leaves) await touch(scanRoot, `${leaf}.txt`, '本次工作记录已核对。')
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, topic: '教学相关', subdir,
    })), [], (fileName) => fileName.replace(/\.txt$/, ''))
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 3)
    for (const proposal of proposals) {
      assert.equal(proposal.targetPath, join(scanRoot, '教学相关', '其他资料', proposal.fileName))
      assert.equal(proposal.confidenceTier, 'medium')
      assert.match(proposal.reason, /其他资料/)
    }
  })

  it('只补试同一批遗漏的用途，保留已通过校验的主题', async () => {
    await touch(scanRoot, '测量结果.txt', '测量过程已有结果和结论')
    await touch(scanRoot, '进货笔记.txt', '笔记摘要，采购双方确认交货期限')
    const calls: Array<{ names: string[]; knownTopics: string[] }> = []
    const service = createService(async (categories, knownTopics) => {
      calls.push({ names: categories.map(({ subdir }) => subdir), knownTopics })
      const subdir = categories[0]!.subdir
      return [{ categoryIndex: 1, topic: subdir === '笔记' ? '文书档案' : '教学相关', subdir }]
    })
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.equal(job.degradation, null)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0]!.names, ['测量结果'])
    assert.ok(calls[0]!.knownTopics.includes('教学相关'))
    assert.deepEqual(service.listProposals(task.id).items.map(({ targetPath }) => targetPath).sort(), [
      join(scanRoot, '教学相关', '其他资料', '测量结果.txt'),
      join(scanRoot, '教学相关', '笔记', '进货笔记.txt'),
    ].sort())
  })

  it('补试后仍未对齐的用途只统计一次，已归纳的用途保留原大类', async () => {
    await touch(scanRoot, '进货笔记.txt', '笔记摘要，采购双方约定了交付日期。')
    await touch(scanRoot, '测量结果.txt', '测量有完整结果与结论。')
    const service = createService(async (categories) => categories.flatMap(({ subdir }, index) =>
      subdir === '笔记' ? [{ categoryIndex: index + 1, topic: '文书档案', subdir }] : []))
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /1 个用途名称未能与输入对齐，已按其他资料处理/)
    assert.deepEqual(service.listProposals(task.id).items.map(({ targetPath }) => targetPath).sort(), [
      join(scanRoot, '其他资料', '测量结果.txt'),
      join(scanRoot, '教学相关', '笔记', '进货笔记.txt'),
    ].sort())
  })

  it('父目录命中排除或指向授权范围外时回退，其他目录建议仍有效', async () => {
    await touch(scanRoot, '财务部电子发票.txt', '发票金额和日期')
    await touch(scanRoot, '技术文档-服务器部署.txt', '技术文档中说明上线前先校验固件版本')
    await touch(scanRoot, '项目会议纪要.txt', '会议讨论和负责人')
    await symlink(workDir, join(scanRoot, '系统与技术'), process.platform === 'win32' ? 'junction' : 'dir')
    const service = createService(async () => [])

    const task = await service.createTask({ rangeRoots: [scanRoot], exclusions: { keywords: ['财务与税务'] } })
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /进入兜底目录/)
    const targets = new Map(service.listProposals(task.id).items.map(({ fileName, targetPath }) => [fileName, targetPath]))
    assert.equal(targets.size, 3)
    assert.equal(targets.get('财务部电子发票.txt'), join(scanRoot, '其他资料', '财务部电子发票.txt'))
    assert.equal(targets.get('技术文档-服务器部署.txt'), join(scanRoot, '其他资料', '技术文档-服务器部署.txt'))
    assert.equal(targets.get('项目会议纪要.txt'), join(scanRoot, '办公与项目', '会议纪要', '项目会议纪要.txt'))
    assert.equal(existsSync(join(workDir, '技术文档')), false)
  })

  it('模型输出非法时保留需复核，规则模式继续直接应用用途分类', async () => {
    await touch(scanRoot, '测量结果.txt', '测量过程已有结果和结论')
    await touch(scanRoot, '现场笔记.txt', '笔记摘要，采购双方确认交货期限')
    let groupingCalls = 0
    const service = createService(async () => {
      groupingCalls++
      throw new ModelRequestError('模型输出不是合法 JSON', 'output')
    })
    const local = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, local.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /进入兜底目录/)
    assert.equal(groupingCalls, 1)
    const localItems = service.listProposals(local.id).items
    const localTargets = localItems.map((proposal) => proposal.targetPath).sort()
    assert.deepEqual(localTargets, [
      join(scanRoot, '其他资料', '测量结果.txt'),
      join(scanRoot, '教学相关', '笔记', '现场笔记.txt'),
    ].sort())
    const localByName = new Map(localItems.map(item => [item.fileName, item]))
    assert.ok(localItems.some(({ topic }) => topic === '其他资料'))
    assert.equal(localByName.get('测量结果.txt')?.confidenceTier, 'medium')
    assert.equal(localByName.get('现场笔记.txt')?.confidenceTier, 'medium')

    service.patchModelConfig({ mode: 'rules' })
    const rules = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, rules.id)).status, 'completed')
    assert.equal(groupingCalls, 1)
    assert.deepEqual(service.listProposals(rules.id).items.map((proposal) => proposal.targetPath).sort(), [
      join(scanRoot, '未归类', '测量结果.txt'),
      join(scanRoot, '教学相关', '笔记', '现场笔记.txt'),
    ].sort())
  })

  it('已撤销的执行记录不会覆盖本轮大类或跳过遗漏用途的补试', async () => {
    const report = '测量结果.txt'
    const contract = '进货笔记.txt'
    await touch(scanRoot, report, '测量结果和结论。')
    await touch(scanRoot, contract, '笔记摘要，采购与交付约定。')
    let response: 'complete' | 'partial' | 'timeout' | 'different' = 'complete'
    let groupingCalls = 0
    const service = createService(async (categories) => {
      groupingCalls += 1
      if (response === 'timeout') throw new ModelRequestError('请求超时', 'timeout')
      const suggestions = categories.map(({ subdir }, index) => ({
        categoryIndex: index + 1, subdir,
        topic: response === 'different' ? '规章制度' : subdir === '笔记' ? '文书档案' : '教学相关',
      }))
      return response === 'partial' ? suggestions.slice(0, 1) : suggestions
    })
    const old = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, old.id)).status, 'completed')
    const approved = service.listProposals(old.id).items
    service.patchProposals(old.id, [{ op: 'confirm', proposalIds: approved.map(({ id }) => id) }])
    const execution = await service.execute(old.id)
    assert.equal(execution.counts.success, 2)
    assert.equal((await service.revert(old.id, { executionId: execution.executionId })).result, 'completed')

    response = 'timeout'
    const current = await service.createTask({ rangeRoots: [scanRoot] })
    const job = await scanAndWait(service, current.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /进入兜底目录/)
    const proposals = service.listProposals(current.id).items
    assert.deepEqual(proposals.map(({ targetPath }) => targetPath).sort(), [
      join(scanRoot, '教学相关', '笔记', contract), join(scanRoot, '其他资料', report),
    ].sort())
    assert.ok(proposals.every(({ reason }) => !reason.includes('沿用本目录历史大类')))

    response = 'partial'
    const partial = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, partial.id)).status, 'completed')
    assert.deepEqual(service.listProposals(partial.id).items.map(({ targetPath }) => targetPath).sort(),
      approved.map(({ targetPath }) => targetPath).sort())
    assert.equal(groupingCalls, 3, '已撤销的执行不能跳过补试')

    response = 'different'
    const different = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, different.id)).status, 'completed')
    assert.deepEqual(service.listProposals(different.id).items.map(({ targetPath }) => targetPath).sort(),
      [join(scanRoot, '教学相关', '笔记', contract), join(scanRoot, '规章制度', '其他资料', report)].sort())

    const onlyReport = await service.createTask({ rangeRoots: [scanRoot], exclusions: { keywords: ['进货笔记'] } })
    assert.equal((await scanAndWait(service, onlyReport.id)).status, 'completed')
    assert.deepEqual(service.listProposals(onlyReport.id).items.map(({ targetPath }) => targetPath), [
      join(scanRoot, '规章制度', '其他资料', report),
    ])
    assert.equal(groupingCalls, 5)

    db.prepare('UPDATE execution_items SET to_path = ? WHERE task_id = ? AND to_path = ?')
      .run(join(scanRoot, '学习资料', '测量结果', report), old.id, join(scanRoot, '教学相关', '测量结果', report))
    response = 'timeout'
    const afterLegacy = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, afterLegacy.id)).status, 'completed')
    assert.deepEqual(service.listProposals(afterLegacy.id).items.map(({ targetPath }) => targetPath).sort(), [
      join(scanRoot, '其他资料', report),
      join(scanRoot, '教学相关', '笔记', contract),
    ].sort())
  })

  it('纯数字且无正文及无意义用途各自归入固定复核目录', async () => {
    await touch(scanRoot, '123.txt', '')
    await touch(scanRoot, '来源不明.txt', '内容暂时没有说明用途')
    await touch(scanRoot, '部署说明.txt', '记录上线操作与系统回滚')
    const service = createService(async (categories) => {
      assert.equal(categories.length, 1)
      assert.ok(!['合成文档', '待整理资料'].includes(categories[0]!.subdir))
      return [{ categoryIndex: 1, topic: '系统与技术', subdir: '上线步骤' }]
    }, [], (name) => name === '部署说明.txt' ? '上线步骤' : name === '123.txt' ? '待整理资料' : '合成文档')
    const task = await service.createTask({ rangeRoots: [scanRoot] })
    assert.equal((await scanAndWait(service, task.id)).status, 'completed')
    const items = service.listProposals(task.id).items
    const review = items.filter(({ targetPath, fileName }) => targetPath === join(scanRoot, '未归类', fileName))
    assert.deepEqual(review.map(({ fileName, targetPath }) => [fileName, targetPath]).sort(), [
      ['123.txt', join(scanRoot, '未归类', '123.txt')],
      ['来源不明.txt', join(scanRoot, '未归类', '来源不明.txt')],
    ])
    assert.equal(items.find(({ fileName }) => fileName === '部署说明.txt')?.targetPath,
      join(scanRoot, '系统与技术', '其他资料', '部署说明.txt'))
    assert.equal(items.find(({ fileName }) => fileName === '部署说明.txt')?.confidenceTier, 'medium')
  })

  it('具体大类被排除时进入其他资料，未归类也被排除时保留原位', async () => {
    await touch(scanRoot, '测量结果.txt', '测量结果和结论。')
    await touch(scanRoot, '进货笔记.txt', '笔记摘要，采购与交付约定。')
    let usePresetLeaf = true
    const service = createService(async (categories) => categories.map(({ subdir }, index) => ({
      categoryIndex: index + 1, subdir: usePresetLeaf ? subdir : '自造用途', topic: '学术科研',
    })))
    const input = {
      rangeRoots: [scanRoot],
      exclusions: { dirs: ['学术科研', '其他资料', '未归类'].map((name) => join(scanRoot, name)) },
    }
    const presetTask = await service.createTask({ ...input, exclusions: { dirs: [join(scanRoot, '学术科研')] } })
    const presetJob = await scanAndWait(service, presetTask.id)
    assert.equal(presetJob.status, 'completed')
    assert.match(presetJob.degradation ?? '', /进入兜底目录/)
    const presetProposals = service.listProposals(presetTask.id).items
    assert.deepEqual(presetProposals.map(({ targetPath }) => targetPath).sort(), [
      join(scanRoot, '其他资料', '测量结果.txt'),
      join(scanRoot, '教学相关', '笔记', '进货笔记.txt'),
    ].sort())
    const presetByName = new Map(presetProposals.map(item => [item.fileName, item]))
    assert.ok(presetProposals.some(({ topic }) => topic === '其他资料'))
    assert.equal(presetByName.get('测量结果.txt')?.confidenceTier, 'medium')
    assert.equal(presetByName.get('进货笔记.txt')?.confidenceTier, 'medium')

    usePresetLeaf = false
    const task = await service.createTask(input)
    const job = await scanAndWait(service, task.id)
    assert.equal(job.status, 'completed')
    assert.match(job.degradation ?? '', /两级目录未通过校验/)
    const proposals = service.listProposals(task.id).items
    assert.equal(proposals.length, 2)
    assert.ok(proposals.filter(p => !p.fileName.includes('笔记')).every(({ confidenceTier, reason }) => confidenceTier === 'low' && reason.includes('待用户指定目标')))
    assert.ok(proposals.filter(p => !p.fileName.includes('笔记')).every(item => item.status === 'excluded' && item.targetPath === item.fromPath))
  })
})

it('FR-06、BR-01：混合目录无需模型也能按用途合并同义词，预览不移动文件', async () => {
  const service = new TaskService(db, fakePolicy())
  const cases = [
    ['设计作品集.txt', '创作与设计', '作品集'],
    ['春季演出日程.txt', '创作与设计', '演出安排'],
    ['晚会节目单.txt', '创作与设计', '演出安排'],
    ['员工工资条.txt', '人事与求职', '薪酬明细'],
    ['季度损益表.txt', '财务与税务', '财务报表'],
    ['新平台项目排期.txt', '办公与项目', '项目任务'],
    ['旧系统项目进度.txt', '办公与项目', '项目成果'],
    ['部门任务清单.txt', '办公与项目', '工作要求'],
    ['团队月度工作报告.txt', '办公与项目', '工作成果'],
    ['家庭电费账单.txt', '家庭与生活', '生活账单'],
    ['门诊化验单.txt', '医疗与健康', '医学检验'],
    ['客户名录.txt', '商业与运营', '客户资料'],
    ['出差行程.txt', '出行与旅行', '行程计划'],
    ['酒店订单.txt', '出行与旅行', '出行预订'],
    ['机票订单.txt', '出行与旅行', '出行预订'],
    ['开题报告.txt', '学术科研', '科研准备'],
    ['研究计划.txt', '学术科研', '科研准备'],
  ] as const
  for (const [name, , leaf] of cases) await touch(scanRoot, name, leaf + '示例')
  const before = await snapshotTree(scanRoot)
  const task = await service.createTask({ rangeRoots: [scanRoot] })
  await scanAndWait(service, task.id)
  const rows = service.listProposals(task.id, {}).items
  for (const [name, topic, leaf] of cases) {
    assert.equal(rows.find(item => item.fileName === name)?.targetPath, join(scanRoot, topic, leaf, name))
  }
  assert.deepEqual(await snapshotTree(scanRoot), before)
})
