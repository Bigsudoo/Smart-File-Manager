/**
 * 设置（FR-17）：默认值、校验、持久化，以及真正生效的几个开关：
 * - 长期排除名单合并进新任务（FR-03、BR-06）；
 * - 冲突策略 rename 自动改名（BR-20/BR-21）；
 * - 命名模板用于保留两份（BR-21）；
 * - 撤销窗口影响撤销判定（D-02）。
 */

import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openDatabase, type Database } from '../src/domain/db.ts'
import { TaskService } from '../src/domain/service.ts'
import { cleanup, fakePolicy, makeTempDir, scanAndWait, touch } from './helpers.ts'

let workDir: string
let db: Database
let service: TaskService

beforeEach(async () => {
  workDir = await makeTempDir('folio-settings-work-')
  db = openDatabase(join(workDir, 'folio.db'))
  service = new TaskService(db, fakePolicy())
})

afterEach(async () => {
  db.close()
  await cleanup(workDir)
})

async function withScanRoot(files: string[]): Promise<string> {
  const root = await makeTempDir('folio-settings-scan-')
  for (const name of files) await touch(root, name, `content-${name}`)
  return root
}

describe('设置默认值与持久化', () => {
  it('FR-17：正文改名建议默认关闭，独立于同名处理并校验开关类型', () => {
    assert.equal(service.getSettings().suggestNamesFromContent, false)
    service.patchSettings({ suggestNamesFromContent: true })
    const reopened = new TaskService(db, fakePolicy())
    assert.equal(reopened.getSettings().suggestNamesFromContent, true)
    assert.equal(reopened.getSettings().conflictPolicy, 'skip')
    assert.throws(() => reopened.patchSettings({ suggestNamesFromContent: 'false' as unknown as boolean }),
      { code: 'E_INVALID_ARGUMENT' })
    assert.equal(reopened.patchSettings({ suggestNamesFromContent: false }).suggestNamesFromContent, false)
  })

  it('默认值符合 SRS 6.2', () => {
    const settings = service.getSettings()
    assert.equal(settings.undoWindowHours, 24)
    assert.equal('maxBatch' in settings, false)
    assert.equal(settings.conflictPolicy, 'skip')
    assert.equal(settings.logRetentionDays, 90)
    assert.equal(settings.protectedDirPolicy, 'skip')
    assert.equal(settings.modelMode, 'local')
    assert.deepEqual(settings.exclusionRules, [])
  })

  it('修改后持久化，并同步撤销窗口的单值键', () => {
    const saved = service.patchSettings({ undoWindowHours: 48, conflictPolicy: 'rename' })
    assert.equal(saved.undoWindowHours, 48)
    assert.equal('maxBatch' in saved, false)

    const reopened = new TaskService(db, fakePolicy())
    assert.equal(reopened.getSettings().undoWindowHours, 48)
    assert.equal(reopened.getSettings().conflictPolicy, 'rename')

    const row = db.prepare("SELECT value FROM settings WHERE key = 'undoWindowHours'").get() as { value: string }
    assert.equal(row.value, '48')
  })

  it('数值越界/非整数返回 E_INVALID_ARGUMENT', () => {
    assert.throws(() => service.patchSettings({ undoWindowHours: 0 }), { code: 'E_INVALID_ARGUMENT' })
    assert.throws(() => service.patchSettings({ undoWindowHours: 169 }), { code: 'E_INVALID_ARGUMENT' })
    assert.throws(() => service.patchSettings({ undoWindowHours: 24.5 }), { code: 'E_INVALID_ARGUMENT' })
    assert.throws(() => service.patchSettings({ logRetentionDays: 6 }), { code: 'E_INVALID_ARGUMENT' })
  })

  it('旧版设置中的 maxBatch 读取时忽略，不再出现在设置对象中', () => {
    db.prepare(
      "INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(JSON.stringify({ undoWindowHours: 48, conflictPolicy: 'rename', maxBatch: 500 }))
    const settings = service.getSettings()
    assert.equal('maxBatch' in settings, false)
    assert.equal(settings.undoWindowHours, 48)
    assert.equal(settings.conflictPolicy, 'rename')
  })

  it('云端模式暂停，即使曾同意也无法启用（BR-08）', () => {
    assert.throws(() => service.patchSettings({ modelMode: 'cloud' }), { code: 'E_FEATURE_DISABLED' })
    assert.throws(() => service.patchSettings({ modelMode: 'cloud', cloudConsent: true }), { code: 'E_FEATURE_DISABLED' })
  })

  it('关闭受保护目录默认跳过必须确认风险（BR-25）', () => {
    assert.throws(() => service.patchSettings({ protectedDirPolicy: 'ask' }), { code: 'E_FEATURE_DISABLED' })
    const saved = service.patchSettings({ protectedDirPolicy: 'ask', confirmRisk: true })
    assert.equal(saved.protectedDirPolicy, 'ask')
  })

  it('命名模板必须保留 {name}/{n}/{ext}（BR-21）', () => {
    assert.throws(() => service.patchSettings({ renameTemplate: '{name}' }), { code: 'E_INVALID_ARGUMENT' })
    assert.throws(() => service.patchSettings({ renameTemplate: '{name} ({n})' }), { code: 'E_INVALID_ARGUMENT' })
  })
})

describe('设置的实际效果', () => {
  it('长期排除名单合并进新任务，并在扫描时跳过（FR-03、BR-06）', async () => {
    const root = await withScanRoot(['实验三-实验报告.pdf', '机密资料.pdf'])
    try {
      service.patchSettings({ exclusionRules: [{ type: 'keyword', value: '机密', enabled: true }] })
      const task = await service.createTask({ rangeRoots: [root] })
      assert.ok(task.exclusions.keywords.includes('机密'))

      const job = await scanAndWait(service, task.id)
      assert.equal(job.status, 'completed')
      const names = service.listProposals(task.id).items.map((item) => item.fileName)
      assert.ok(names.includes('实验三-实验报告.pdf'))
      assert.ok(!names.some((name) => name.includes('机密')))
    } finally {
      await cleanup(root)
    }
  })

  it('冲突策略 rename：检测到冲突时自动改名解决（BR-20）', async () => {
    const root = await withScanRoot(['实验三-实验报告.pdf'])
    try {
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      await touch(join(root, '未归类'), '实验三-实验报告.pdf', 'existing')
      service.patchSettings({ conflictPolicy: 'rename' })

      const detected = await service.detectConflicts(task.id)
      assert.equal(detected.created, 1)

      const conflict = service.listConflicts(task.id).items[0]!
      assert.equal(conflict.resolved, true)
      assert.equal(conflict.strategy, 'keepBoth')

      const proposal = service.listProposals(task.id).items.find((item) => item.fileName === '实验三-实验报告.pdf')!
      assert.equal(proposal.status, 'pending')
      assert.ok(proposal.targetPath.endsWith('实验三-实验报告 (1).pdf'), proposal.targetPath)
    } finally {
      await cleanup(root)
    }
  })

  it('命名模板用于「保留两份」的新文件名（BR-21）', async () => {
    const root = await withScanRoot(['实验三-实验报告.pdf'])
    try {
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      await touch(join(root, '未归类'), '实验三-实验报告.pdf', 'existing')
      await service.detectConflicts(task.id)

      service.patchSettings({ renameTemplate: '{name}-副本{n}{ext}' })
      const conflict = service.listConflicts(task.id).items[0]!
      const resolved = await service.resolveConflict(task.id, conflict.id, { strategy: 'keepBoth' })
      assert.ok(resolved.targetPath.endsWith('实验三-实验报告-副本1.pdf'), resolved.targetPath)
    } finally {
      await cleanup(root)
    }
  })

  it('撤销窗口设置影响撤销判定（D-02）', async () => {
    const root = await withScanRoot(['实验三-实验报告.pdf'])
    try {
      const task = await service.createTask({ rangeRoots: [root] })
      await scanAndWait(service, task.id)
      const proposal = service.listProposals(task.id).items[0]!
      service.patchProposals(task.id, [{ op: 'confirm', proposalIds: [proposal.id] }])
      const report = await service.execute(task.id)

      db.prepare('UPDATE execution_items SET finished_at = ? WHERE task_id = ?').run(
        new Date(Date.now() - 2 * 3600_000).toISOString(),
        task.id,
      )
      service.patchSettings({ undoWindowHours: 1 })
      await assert.rejects(service.revert(task.id, { executionId: report.executionId }), {
        code: 'E_UNDO_WINDOW_EXPIRED',
      })
    } finally {
      await cleanup(root)
    }
  })
})
