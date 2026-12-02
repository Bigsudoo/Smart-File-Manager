/**
 * 任务服务：授权、扫描、预览、建议修改。
 *
 * 依据 docs/srs.md：
 * - FR-01 ~ FR-07：创建任务、扫描、生成建议、可编辑预览；
 * - BR-01：预览阶段任何修改只写数据库，绝不触碰文件系统；
 * - BR-04 / BR-05 / BR-06：目标路径统一走 assertWritableTarget；
 * - DC-01：建议的目标路径必须位于授权范围内且不在排除项中。
 *
 * 本切片**不实现执行与撤销**（FR-09 / FR-11），执行需按 ADR-002 的日志事务与
 * ADR-003 的句柄校验实现，属于下一迭代。
 */

import { createHash, randomUUID } from 'node:crypto'
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, parse, resolve } from 'node:path'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import type { Database } from './db.ts'
import { withTransaction, readSchemaVersion } from './db.ts'
import { DomainError, isDomainError } from './errors.ts'
import { assertWritableTarget, emptyExclusions, foldPath as foldFilesystemPath, isWithin } from './paths.ts'
import { isHardProtected, type ProtectedPolicy } from './policy.ts'
import {
  RuleBasedAdapter,
  CLASSIFICATION_SUBDIRS,
  UNCLASSIFIED_GROUP,
  analyzeRuleMatches,
  isIncludedType,
  resolveTargetPath,
  type Classification,
  type ModelAdapter,
  type RuleMatchAnalysis,
} from './classify.ts'
import {
  CLASSIFY_PROMPT_VERSION,
  DEFAULT_LOCAL_ENDPOINTS,
  DEFAULT_MODEL_CONFIG,
  ModelRequestError,
  UNAVAILABLE_SECRET_STORE,
  isCloudModelName,
  isLocalUrl,
  normalizeCategoryName,
  type CategoryGrouping,
  type CategorySummary,
  type ModelConfig,
  type ModelDiscovery,
  type ModelFilePayload,
  type ModelSuggestion,
  type ModelTestResult,
  type SecretStore,
} from './model.ts'
import { ModelSupervisor, modelRequestFailure, type ClassificationClient } from './model-supervisor.ts'
import { pickEmbeddingModel, planSemanticClassification, type SemanticExample, type SemanticPlan } from './semantic.ts'
import { ScanAbortError, ScanControl, walkRoot } from './scan.ts'
import { NodeFileOps, type FileOps } from './file-ops.ts'
import { extractPdfOcr, extractPdfText, extractSnippet, OFFICE_MAX_BYTES, PDF_MAX_BYTES, type SnippetResult } from './content.ts'
import { isTextLike } from '../shared/text-extract.mjs'
import { Journal } from './journal.ts'
import { MoveTransaction } from './executor.ts'
import { RecoveryService, type RecoveryResult } from './recovery.ts'
import type {
  ChangeListExport,
  ConfidenceTier,
  ConflictItem,
  ConflictPage,
  ConflictStrategy,
  CreateTaskInput,
  DuplicateGroup,
  DuplicatePage,
  ExecutionBatch,
  ExecutionBatchPage,
  ExecutionBatchRevert,
  ExecutionItemDto,
  Exclusions,
  FileType,
  IndexBuildInput,
  IndexInfo,
  IndexPage,
  PatchRejection,
  PatchResult,
  Proposal,
  ProposalCounts,
  ProposalOperation,
  ProposalPage,
  ProposalStatus,
  ResolveConflictInput,
  ScanJob,
  ScanJobStats,
  ScanJobStatus,
  ScanPhase,
  ScopeItem,
  ScannedFile,
  SearchInput,
  SearchItem,
  SearchResponse,
  Settings,
  SettingsPatch,
  Task,
  TaskPage,
  TaskStats,
} from './types.ts'
import { DEFAULT_SETTINGS } from './types.ts'

const DEFAULT_INCLUDE_TYPES: FileType[] = ['document', 'archive', 'image']
const INSERT_BATCH = 500

interface TaskRow {
  id: string
  status: string
  range_roots: string
  include_types: string
  exclusions: string
  protected_dir_policy: string
  stats: string
  created_at: string
  started_at: string | null
  finished_at: string | null
}

interface ProposalRow {
  id: string
  task_id: string
  file_id: string
  target_path: string
  keywords: string
  snippet: string
  confidence_tier: string
  status: string
  reason: string
  topic: string | null
  conflict_id: string | null
  file_name: string
  file_type: string
  size: number
  mtime_ms: number
  abs_path: string
}

/** 冲突检测扫描用的最小行集。 */
interface ConflictProposalRow {
  proposal_id: string
  target_path: string
  abs_path: string
  size: number
  mtime_ms: number
}

/** 检索索引行。 */
interface IndexDocRow {
  id: string
  root: string
  path: string
  name: string
  file_type: string
  size: number
  mtime_ms: number
  snippet: string
  tokens: string
  updated_at: string
  stale: number
}

/** 冲突查询的联表行（conflicts ⋈ proposals ⋈ files）。 */
interface ConflictJoinRow {
  id: string
  proposal_id: string
  target_path: string
  existing_size: number | null
  existing_mtime_ms: number | null
  strategy: string | null
  resolved: number
  abs_path: string
  size: number
  mtime_ms: number
}

const CONFLICT_SELECT = `
  SELECT c.id AS id, c.proposal_id AS proposal_id, c.target_path AS target_path,
         c.existing_size AS existing_size, c.existing_mtime_ms AS existing_mtime_ms,
         c.strategy AS strategy, c.resolved AS resolved,
         f.abs_path AS abs_path, f.size AS size, f.mtime_ms AS mtime_ms
  FROM conflicts c
  JOIN proposals p ON p.id = c.proposal_id
  JOIN files f ON f.id = p.file_id`

/** 扫描作业的内存状态（不落库：进程崩溃后无需恢复“进度”，文件系统只读未受影响）。 */
interface ScanJobState {
  scanId: string
  taskId: string
  status: ScanJobStatus
  phase: ScanPhase
  processed: number
  total: number
  currentPath: string | null
  stats: ScanJobStats
  control: ScanControl
  failure: string | null
  degradation: string | null
  truncated: boolean
}

export interface ListProposalsOptions {
  group?: 'directory' | 'topic'
  status?: ProposalStatus
  confidenceTier?: ConfidenceTier
  limit?: number
  /** 分页游标：base64(offset)，由上一次响应返回；不传表示第一页。 */
  cursor?: string
}

export interface ExecuteOptions {
  /** 单批上限（D-03），默认 2000。 */
  limit?: number
}

export interface ExecutionReportDto {
  executionId: string
  taskId: string
  status: 'completed' | 'partially_failed'
  counts: { success: number; failed: number }
  items: ExecutionItemDto[]
}

export interface RevertOptions {
  executionId: string
  /** all：全部尝试并报告不可恢复项；recoverableOnly：只撤销可恢复项，其余标 skipped。 */
  mode?: 'all' | 'recoverableOnly'
}

export interface RevertItemDto {
  executionItemId: string
  result: 'reverted' | 'skipped' | 'failed' | 'notRecoverable'
  reason: string | null
  code: string | null
}

export interface RevertReportDto {
  revertId: string
  taskId: string
  result: 'completed' | 'partially_completed' | 'failed'
  items: RevertItemDto[]
}

export interface JournalEntryDto {
  seq: number
  executionItemId: string | null
  op: string
  fromPath: string
  toPath: string
  state: string
}

export interface JournalPageDto {
  items: JournalEntryDto[]
  nextCursor: string | null
}

/** GET /v1/health 的响应结构（OAS: Health）。 */
export interface HealthSnapshot {
  version: string
  db: { ok: boolean; schemaVersion: number }
  model: {
    mode: 'rules' | 'local' | 'cloud'
    status: 'ready' | 'loading' | 'unavailable'
    detail: string | null
    hasKey: boolean
  }
}

const DEFAULT_CATEGORY_TOPICS: readonly string[] = ['其他资料', '分类资料']

interface CategoryPlacement {
  targetDir: string
  topic: string
  compacted?: boolean
  fallback?: 'history' | 'default'
}

interface CategoryTree {
  placements: Map<string, CategoryPlacement>
  unplaced: Set<string>
  usedFallback: boolean
}

interface CategoryLeaf {
  name: string
  count: number
  sourceKeys: string[]
}

export class TaskService {
  private readonly db: Database
  private readonly policy: ProtectedPolicy
  private readonly adapter: ModelAdapter
  private readonly ops: FileOps
  private readonly journal: Journal
  private readonly secrets: SecretStore
  private readonly modelSupervisor: (config: {
    baseUrl: string
    model: string
    apiKey: string
  }) => ModelSupervisor
  /** FR-19：按任务保存扫描作业（内存态，不落库）。 */
  private readonly scans = new Map<string, ScanJobState>()
  private readonly journalNote = '执行与撤销均已接入（FR-09 ~ FR-12）；撤销窗口由设置项 undoWindowHours 控制'

  constructor(
    db: Database,
    policy: ProtectedPolicy,
    adapter?: ModelAdapter,
    ops?: FileOps,
    secrets?: SecretStore,
    modelClientFactory?: (config: { baseUrl: string; model: string; apiKey: string }) => ClassificationClient,
  ) {
    this.db = db
    this.policy = policy
    this.adapter = adapter ?? new RuleBasedAdapter()
    this.ops = ops ?? new NodeFileOps()
    this.journal = new Journal(db)
    this.secrets = secrets ?? UNAVAILABLE_SECRET_STORE
    // 保留构造参数作为注入点，并把旧客户端替身也接入同一模型边界。
    this.modelSupervisor = (connection) => {
      const injected = modelClientFactory?.(connection)
      return injected instanceof ModelSupervisor ? injected : new ModelSupervisor(() => ({
        config: { baseUrl: connection.baseUrl, model: connection.model }, apiKey: connection.apiKey,
      }), injected)
    }
  }

  /** FR-01 / FR-02 / FR-03：登记授权范围与排除项。 */
  async createTask(input: CreateTaskInput): Promise<Task> {
    if (!Array.isArray(input.rangeRoots) || input.rangeRoots.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '至少需要选择一个目录')
    }

    const settings = this.getSettings()
    const includeTypes = input.includeTypes ?? DEFAULT_INCLUDE_TYPES
    const exclusions: Exclusions = { ...emptyExclusions(), ...input.exclusions }
    // FR-03：长期排除名单跨任务生效；任务级排除项优先级与之相同（BR-06）。
    for (const rule of settings.exclusionRules) {
      if (!rule.enabled) continue
      const key = rule.type === 'dir' ? 'dirs' : rule.type === 'keyword' ? 'keywords' : 'extensions'
      exclusions[key].push(rule.value)
    }
    const scopes: ScopeItem[] = []

    for (const raw of input.rangeRoots) {
      const root = resolve(raw)
      await this.assertAuthorizableRoot(root)
      scopes.push({ path: root, fileCount: 0, readable: true })
    }

    const task: Task = {
      id: randomUUID(),
      status: 'authorized',
      rangeRoots: scopes,
      includeTypes,
      exclusions,
      protectedDirPolicy: input.protectedDirPolicy ?? settings.protectedDirPolicy,
      stats: emptyStats(),
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
    }

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO tasks
           (id, status, range_roots, include_types, exclusions, protected_dir_policy, stats, created_at, started_at, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          task.id,
          task.status,
          JSON.stringify(task.rangeRoots),
          JSON.stringify(task.includeTypes),
          JSON.stringify(task.exclusions),
          task.protectedDirPolicy,
          JSON.stringify(task.stats),
          task.createdAt,
          null,
          null,
        )
      const insertScope = this.db.prepare(
        'INSERT INTO scope_items (id, task_id, path, file_count, readable) VALUES (?, ?, ?, ?, ?)',
      )
      for (const scope of scopes) {
        insertScope.run(randomUUID(), task.id, scope.path, 0, 1)
      }
    })

    return task
  }

  private async assertAuthorizableRoot(root: string): Promise<void> {
    if (root === parse(root).root) {
      throw new DomainError('E_PATH_OUT_OF_SCOPE', '不能把整个卷根作为授权范围', { root })
    }
    if (this.policy.failClosed) {
      throw new DomainError('E_PATH_PROTECTED', '保护清单不完整，拒绝创建任务', {
        missingEnv: this.policy.missingEnv,
      })
    }
    try {
      const info = await stat(root)
      if (!info.isDirectory()) {
        throw new DomainError('E_INVALID_ARGUMENT', '授权路径不是目录', { root })
      }
      await access(root)
    } catch (error) {
      if (isDomainError(error)) throw error
      throw new DomainError('E_PERMISSION_DENIED', '授权目录不可读', { root })
    }
    // 硬保护判定放在可读性之后，保证错误码顺序稳定（ADR-003 D-4）。
    if (isHardProtected(root, this.policy)) {
      throw new DomainError('E_PATH_PROTECTED', '授权目录位于受保护范围', { root })
    }
  }

  /**
   * FR-05 / FR-19：启动扫描作业（异步），立即返回 ScanJob 快照（OAS 202）。
   *
   * 扫描在后台推进，进度与状态由 `getScanJob` 轮询（NFR-P-10：≥1Hz）。
   * 同一任务同一时刻只允许一个扫描作业（E_TASK_BUSY）；
   * 扫描只读文件系统，任何写入都只发生在数据库（BR-01）。
   */
  startScan(taskId: string): ScanJob {
    const task = this.requireTask(taskId)
    const existing = this.scans.get(taskId)
    if (
      existing !== undefined &&
      (existing.status === 'running' || existing.status === 'paused' || existing.status === 'cancelling')
    ) {
      throw new DomainError('E_TASK_BUSY', '该任务已有正在运行的扫描作业', { taskId })
    }
    if (task.status !== 'authorized') {
      // 重复扫描会复制建议；重新整理同一目录应创建新任务（FR-15）。
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许扫描`, {
        status: task.status,
      })
    }

    const job: ScanJobState = {
      scanId: randomUUID(),
      taskId,
      status: 'running',
      phase: 'enumerating',
      processed: 0,
      total: 0,
      currentPath: null,
      stats: { succeeded: 0, skipped: 0, failed: 0 },
      control: new ScanControl(),
      failure: null,
      degradation: null,
      truncated: false,
    }
    this.scans.set(taskId, job)
    this.setStatus(taskId, 'scanning', new Date().toISOString())
    void this.runScan(job)
    return this.snapshotScan(job)
  }

  /** FR-19：读取扫描进度。无作业记录时返回 404（E_TASK_NOT_FOUND）。 */
  getScanJob(taskId: string): ScanJob {
    this.requireTask(taskId)
    const job = this.scans.get(taskId)
    if (!job) {
      throw new DomainError('E_TASK_NOT_FOUND', '该任务没有扫描作业记录', { taskId })
    }
    return this.snapshotScan(job)
  }

  /** FR-19：暂停扫描；只允许 running → paused。 */
  pauseScan(taskId: string): ScanJob {
    const job = this.requireJob(taskId)
    if (job.status !== 'running') {
      throw new DomainError('E_TASK_STATE_INVALID', `扫描状态 ${job.status} 不能暂停`, { status: job.status })
    }
    job.control.pause()
    job.status = 'paused'
    return this.snapshotScan(job)
  }

  /** FR-19：继续扫描；只允许 paused → running。 */
  resumeScan(taskId: string): ScanJob {
    const job = this.requireJob(taskId)
    if (job.status !== 'paused') {
      throw new DomainError('E_TASK_STATE_INVALID', `扫描状态 ${job.status} 不能继续`, { status: job.status })
    }
    job.control.resume()
    job.status = 'running'
    return this.snapshotScan(job)
  }

  /** FR-19：取消扫描；只允许 running / paused → cancelling，后台在下一个检查点中止。 */
  cancelScan(taskId: string): ScanJob {
    const job = this.requireJob(taskId)
    if (job.status !== 'running' && job.status !== 'paused') {
      throw new DomainError('E_TASK_STATE_INVALID', `扫描状态 ${job.status} 不能取消`, { status: job.status })
    }
    job.control.cancel()
    job.status = 'cancelling'
    return this.snapshotScan(job)
  }

  private requireJob(taskId: string): ScanJobState {
    this.requireTask(taskId)
    const job = this.scans.get(taskId)
    if (!job) {
      throw new DomainError('E_TASK_STATE_INVALID', '该任务没有可操作的扫描作业', { taskId })
    }
    return job
  }

  private snapshotScan(job: ScanJobState): ScanJob {
    return {
      scanId: job.scanId,
      taskId: job.taskId,
      status: job.status,
      phase: job.phase,
      processed: job.processed,
      total: job.total,
      currentPath: job.currentPath,
      stats: { ...job.stats },
      degradation: job.degradation,
      truncated: job.truncated,
    }
  }

  private async runScan(job: ScanJobState): Promise<void> {
    const { taskId } = job
    try {
      const task = this.requireTask(taskId)
      const allFiles: ScannedFile[] = []
      let skipped = 0

      for (const scope of task.rangeRoots) {
        const result = await walkRoot(scope.path, {
          includeTypes: task.includeTypes,
          exclusions: task.exclusions,
          policy: this.policy,
          skipProjectRoots: task.protectedDirPolicy === 'skip',
          // D-04：单任务扫描上限 10 万，超过部分会被标记 truncated（不静默丢目录）。
          maxFiles: 100_000,
          checkpoint: () => job.control.checkpoint(),
          onProgress: (matched, currentDir) => {
            job.processed = matched
            job.currentPath = currentDir
          },
        })
        allFiles.push(...result.files)
        if (result.stats.truncated) job.truncated = true
        skipped +=
          result.stats.filesSkippedByType +
          result.stats.filesSkippedByExclusion +
          result.stats.symlinksSkipped +
          result.stats.dirsSkippedProtected +
          result.stats.dirsSkippedProject
        job.stats.failed += result.stats.unreadableDirs
        this.db
          .prepare('UPDATE scope_items SET file_count = ? WHERE task_id = ? AND path = ?')
          .run(result.files.length, taskId, scope.path)
      }

      job.stats.succeeded = allFiles.length
      job.stats.skipped = skipped
      const snippets = await this.collectScanSnippets(task, allFiles, job)

      job.phase = 'classifying'
      job.total = allFiles.length
      job.processed = 0
      job.currentPath = null

      // ADR-004：本机模型不可用时回退规则分类（E06）。
      let modelMap: Map<string, Classification> | null = null
      const modelFailures = new Map<string, string>()
      let categoryTree: CategoryTree | undefined
      if (this.modelEnabled()) {
        try {
          job.currentPath = '模型分类中…'
          modelMap = await this.classifyWithModel(task, allFiles, modelFailures, job.control, snippets, (done, total) => {
            job.total = total
            job.processed = done
            job.currentPath = `模型分类 ${done}/${total}`
          })
          if (modelFailures.size > 0) job.degradation = `${modelFailures.size} 份文件的本地模型分类回退到规则，原因见分类依据`
        } catch (error) {
          // 取消/暂停触发的检查点异常必须继续上抛，不能被模型降级吞掉（FR-19）。
          if (error instanceof ScanAbortError) throw error
          job.degradation = '本地模型分类未完成，已使用规则结果'
          modelMap = null
        } finally {
          job.currentPath = null
        }
        job.currentPath = '正在归纳目录树…'
        try {
          categoryTree = await this.buildCategoryTree(task, allFiles, modelMap ?? new Map(), snippets, job.control)
        } catch (error) {
          if (error instanceof ScanAbortError) throw error
        }
        const treeNote = !categoryTree || categoryTree.unplaced.size > 0
          ? '部分文件的两级目录未通过校验，请查看分类依据'
          : categoryTree.usedFallback ? '部分大类已用历史或默认分组，保留两级目录' : null
        if (treeNote) job.degradation = job.degradation ? `${job.degradation}；${treeNote}` : treeNote
      }

      job.phase = 'finalizing'
      job.currentPath = null
      job.total = allFiles.length
      job.processed = 0
      let proposalsCreated = 0
      for (let offset = 0; offset < allFiles.length; offset += INSERT_BATCH) {
        await job.control.checkpoint()
        const batch = allFiles.slice(offset, offset + INSERT_BATCH)
        withTransaction(this.db, () => {
          proposalsCreated += this.persistBatch(taskId, batch, modelMap ?? undefined, snippets, modelFailures, categoryTree)
        })
        job.processed = Math.min(offset + batch.length, allFiles.length)
      }

      await job.control.checkpoint()
      // FR-08：扫描完成后检测同名冲突（只写数据库，BR-01）。
      await this.detectConflicts(taskId)

      const stats: TaskStats = {
        ...task.stats,
        filesScanned: allFiles.length,
        proposalsTotal: proposalsCreated,
      }
      this.db
        .prepare('UPDATE tasks SET status = ?, stats = ?, finished_at = ? WHERE id = ?')
        .run('ready', JSON.stringify(stats), new Date().toISOString(), taskId)
      job.status = 'completed'
    } catch (error) {
      if (error instanceof ScanAbortError) {
        this.discardScan(taskId)
        job.status = 'cancelled'
        return
      }
      job.status = 'failed'
      job.failure = error instanceof Error ? error.message : String(error)
      this.db
        .prepare("UPDATE tasks SET status = 'cancelled', finished_at = ? WHERE id = ?")
        .run(new Date().toISOString(), taskId)
    }
  }

  /**
   * FR-19：取消扫描时丢弃已生成的结果。
   *
   * 只删数据库（建议、文件快照、冲突随外键级联），物理层从未被触碰（BR-01）；
   * 任务状态落到 cancelled，重新整理需要新建任务。
   */
  private discardScan(taskId: string): void {
    withTransaction(this.db, () => {
      this.db.prepare('DELETE FROM proposals WHERE task_id = ?').run(taskId)
      this.db.prepare('DELETE FROM files WHERE task_id = ?').run(taskId)
      this.db
        .prepare("UPDATE tasks SET status = 'cancelled', stats = ?, finished_at = ? WHERE id = ?")
        .run(JSON.stringify(emptyStats()), new Date().toISOString(), taskId)
    })
  }

  /** 正文只读取主进程复核过的授权路径，重定向到其他位置时停止。 */
  private async scanReadPath(task: Task, paths: readonly string[], path: string): Promise<string | null> {
    try {
      const canonical = await realpath(path)
      if (foldFilesystemPath(canonical) !== foldFilesystemPath(path)) return null
      assertWritableTarget(canonical, paths, task.exclusions, this.policy)
      return canonical
    } catch {
      return null
    }
  }

  /** 校验目标及最近存在的祖先，拒绝 junction/symlink 重定向（BR-04）。 */
  private async assertDestinationDirectory(task: Task, scopes: readonly string[], target: string): Promise<void> {
    assertWritableTarget(target, scopes, task.exclusions, this.policy)
    let existing = target
    for (;;) {
      const parent = dirname(existing)
      try {
        const entry = await lstat(existing)
        if (entry.isSymbolicLink() || foldFilesystemPath(await realpath(existing)) !== foldFilesystemPath(existing)) {
          throw new DomainError('E_PATH_OUT_OF_SCOPE', '目标目录经过符号链接或目录联接', { target })
        }
        if (!entry.isDirectory()) {
          throw new DomainError('E_NAME_CONFLICT', '目标目录位置已被文件占用', { target })
        }
        assertWritableTarget(existing, scopes, task.exclusions, this.policy)
        return
      } catch (error) {
        if (isDomainError(error)) throw error
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === existing) {
          throw new DomainError('E_PERMISSION_DENIED', '无法检查目标目录', { target })
        }
        assertWritableTarget(parent, scopes, task.exclusions, this.policy)
        existing = parent
      }
    }
  }

  private async collectScanSnippets(task: Task, files: ScannedFile[], job: ScanJobState): Promise<Map<string, SnippetResult>> {
    const snippets = new Map<string, SnippetResult>()
    const scopes = task.rangeRoots.map((scope) => scope.path)
    const regular: ScannedFile[] = []
    const pdfs: ScannedFile[] = []
    for (const file of files) {
      if (file.fileType !== 'document' && file.fileType !== 'other') continue
      if (!analyzeRuleMatches(file).isAmbiguous) {
        snippets.set(file.absPath, { snippet: '', note: '文件名用途明确，本次跳过正文提取' })
        continue
      }
      const extension = extname(file.absPath).toLowerCase()
      if (extension === '.pdf') {
        pdfs.push(file)
        continue
      }
      const office = ['.doc', '.docx', '.xls', '.xlsx', '.pptx'].includes(extension)
      if (!office && !isTextLike(file.absPath)) continue
      if (office && file.size > OFFICE_MAX_BYTES) {
        snippets.set(file.absPath, { snippet: '', note: 'Office 正文未解析（超过 2 MB 读取上限）' })
      } else {
        regular.push(file)
      }
    }
    const parseBatch = 8
    job.phase = 'parsing'
    job.total = regular.length + pdfs.length
    job.processed = 0
    job.currentPath = null

    for (let offset = 0; offset < regular.length; offset += parseBatch) {
      await job.control.checkpoint()
      const batch = regular.slice(offset, offset + parseBatch)
      await Promise.all(batch.map(async (file) => {
        const path = await this.scanReadPath(task, scopes, file.absPath)
        snippets.set(file.absPath, path ? await extractSnippet(path) : { snippet: '', note: '正文未解析（文件路径或权限已变化）' })
      }))
      job.processed += batch.length
    }

    for (const file of pdfs) {
      await job.control.checkpoint()
      let result: SnippetResult
      if (file.size > PDF_MAX_BYTES) {
        result = { snippet: '', note: 'PDF 正文未解析（超过 64 MiB 读取上限）' }
      } else {
        const path = await this.scanReadPath(task, scopes, file.absPath)
        if (!path) {
          result = { snippet: '', note: 'PDF 正文未解析（文件路径或权限已变化）' }
        } else {
          const text = await extractPdfText(path, 3_000)
          result = text
          if (text.needsOcr) {
            const ocrPath = await this.scanReadPath(task, scopes, path)
            if (ocrPath) {
              const ocr = await extractPdfOcr(ocrPath, 5_000)
              result = { ...ocr, note: [text.note, ocr.note].filter(Boolean).join('；') || null }
            } else {
              result = { snippet: '', note: '扫描件需复核（文件路径或权限已变化）' }
            }
          }
        }
      }
      snippets.set(file.absPath, result)
      job.processed += 1
    }
    return snippets
  }

  private persistBatch(
    taskId: string,
    batch: ScannedFile[],
    modelMap?: Map<string, Classification>,
    snippets?: Map<string, SnippetResult>,
    modelFailures?: Map<string, string>,
    categoryTree?: CategoryTree,
  ): number {
    const insertFile = this.db.prepare(
      `INSERT INTO files (id, task_id, abs_path, rel_path, size, mtime_ms, content_hash, file_type, parse_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const insertProposal = this.db.prepare(
      `INSERT INTO proposals
       (id, task_id, file_id, action, target_path, keywords, snippet, confidence_tier, status, reason, topic, conflict_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )

    const task = this.requireTask(taskId)
    const scopeRoots = task.rangeRoots.map((scope) => scope.path)
    let created = 0

    for (const file of batch) {
      const fileId = randomUUID()
      insertFile.run(
        fileId,
        taskId,
        file.absPath,
        file.relPath,
        file.size,
        Math.round(file.mtimeMs),
        null,
        file.fileType,
        'parsed',
      )

      const parsed = snippets?.get(file.absPath)
      const classification =
        modelMap?.get(file.absPath) ?? this.adapter.classify(file, parsed?.snippet ?? '', parsed?.note ?? null)
      const scopeRoot = this.pickScopeRoot(file.absPath, scopeRoots)
      const targetDir = resolveTargetPath(scopeRoot, classification)
      const placementKey = foldFilesystemPath(targetDir)
      const placement = categoryTree?.placements.get(placementKey)
      const fileName = basename(file.absPath)

      // 目标目录本身也要过 BR-04/BR-05/BR-06；不合法则降级为未归类并标 low。
      let finalDir = placement?.targetDir ?? targetDir
      let finalTier = placement && classification.confidenceTier === 'high' ? 'medium' : classification.confidenceTier
      let topic = placement?.topic ?? classification.topic
      let reason = classification.reason
      if (placement) {
        const source = placement.fallback === 'history' ? '复用本目录已确认的大类'
          : placement.fallback === 'default' ? '使用本地默认大类' : '本地模型归纳的目录层级'
        const compacted = placement.compacted ? '，相近的小类已合并' : ''
        reason = `${reason}；${source}${compacted}，待用户确认`
      } else if (categoryTree?.unplaced.has(placementKey)) {
        finalTier = 'low'
        reason = `${reason}；两级目录未通过路径校验，待用户指定目标`
      }
      const modelFailure = modelFailures?.get(file.absPath)
      if (modelFailure) reason = `${modelFailure}，已回退规则；${reason}`
      if (parsed?.note && !reason.includes(parsed.note)) reason = `${reason}；${parsed.note}`
      try {
        assertWritableTarget(finalDir, scopeRoots, task.exclusions, this.policy)
      } catch (error) {
        if (!isDomainError(error)) throw error
        finalDir = resolveTargetPath(scopeRoot, {
          subdir: '未归类',
          topic: null,
          keywords: [],
          snippet: '',
          confidenceTier: 'low',
          reason: '',
        })
        finalTier = 'low'
        topic = null
        reason = `${reason}；目标目录校验失败（${error.code}），已降级为未归类`
      }

      // 落库的是**完整目标文件路径**（目录 + 原文件名），执行阶段直接作为 toPath。
      const finalTarget = join(finalDir, fileName)

      insertProposal.run(
        randomUUID(),
        taskId,
        fileId,
        'move',
        finalTarget,
        JSON.stringify(classification.keywords),
        classification.snippet,
        finalTier,
        'pending',
        reason,
        topic,
        null,
      )
      created += 1
    }

    return created
  }

  private pickScopeRoot(absPath: string, scopes: readonly string[]): string {
    const lowered = absPath.toLowerCase()
    const hit = scopes.find((scope) => {
      const folded = scope.toLowerCase().replace(/[\\/]+$/, '')
      return lowered === folded || lowered.startsWith(`${folded}\\`) || lowered.startsWith(`${folded}/`)
    })
    return hit ?? scopes[0] ?? parse(absPath).root
  }

  /** FR-07：读取建议（目录树视图与主题聚合视图返回同一批数据）。 */
  listProposals(taskId: string, options: ListProposalsOptions = {}): ProposalPage {
    this.requireTask(taskId)
    const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000)
    let offset = 0
    if (options.cursor) {
      const decoded = Buffer.from(options.cursor, 'base64').toString('utf8')
      if (!/^\d+$/.test(decoded)) {
        throw new DomainError('E_INVALID_ARGUMENT', '分页游标非法', { cursor: options.cursor })
      }
      offset = Number.parseInt(decoded, 10)
    }

    const clauses = ['p.task_id = ?']
    const params: unknown[] = [taskId]
    if (options.status) {
      clauses.push('p.status = ?')
      params.push(options.status)
    }
    if (options.confidenceTier) {
      clauses.push('p.confidence_tier = ?')
      params.push(options.confidenceTier)
    }

    const rows = this.db
      .prepare(
        `SELECT p.*, f.abs_path AS abs_path, f.size AS size, f.mtime_ms AS mtime_ms,
                f.file_type AS file_type,
                substr(f.abs_path, length(f.abs_path) - length(f.rel_path) + 1) AS file_name
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY CASE p.confidence_tier WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                  f.abs_path
         LIMIT ? OFFSET ?`,
      )
      .all(...(params as never[]), limit, offset) as unknown as ProposalRow[]

    const nextOffset = offset + rows.length
    const nextCursor =
      rows.length === limit ? Buffer.from(String(nextOffset), 'utf8').toString('base64') : null

    return {
      items: rows.map(mapProposalRow),
      counts: this.countProposals(taskId),
      nextCursor,
    }
  }

  /**
   * FR-08 / BR-02 / DC-06：检测同名冲突，只写数据库（BR-01）。
   *
   * 冲突来源两类：
   * 1. 目标位置已存在同名文件（BR-02 声称默认跳过，冲突项进独立清单）；
   * 2. 同一任务里两条建议抢同一个 targetPath（DC-06），按源路径排序保留第一条，其余标冲突。
   *
   * 幂等：已有未处理冲突的建议不会重复创建；已排除/已处理的不再检测。
   */
  async detectConflicts(taskId: string): Promise<{ created: number; unresolved: number }> {
    const task = this.requireTask(taskId)
    if (task.status === 'executing') {
      throw new DomainError('E_TASK_BUSY', '任务执行中，不能重新检测冲突', { taskId })
    }

    const rows = this.db
      .prepare(
        `SELECT p.id AS proposal_id, p.target_path AS target_path,
                f.abs_path AS abs_path, f.size AS size, f.mtime_ms AS mtime_ms
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE p.task_id = ? AND p.status IN ('pending', 'confirmed')
         ORDER BY f.abs_path`,
      )
      .all(taskId) as unknown as ConflictProposalRow[]

    const unresolvedRows = this.db
      .prepare('SELECT proposal_id FROM conflicts WHERE task_id = ? AND resolved = 0')
      .all(taskId) as Array<{ proposal_id: string }>
    const unresolved = new Set(unresolvedRows.map((row) => row.proposal_id))

    // 执行成功后源文件已不在原位：这类建议不能再参与冲突检测，旧的未决冲突也应消解（DC-07）。
    // 否则目标目录里刚移入的文件会被误判为"既有同名文件"，把成功项全部标成冲突。
    const staleRows = this.db
      .prepare(
        `SELECT c.id AS conflict_id, c.proposal_id AS proposal_id, f.abs_path AS abs_path
         FROM conflicts c
         JOIN proposals p ON p.id = c.proposal_id
         JOIN files f ON f.id = p.file_id
         WHERE c.task_id = ? AND c.resolved = 0`,
      )
      .all(taskId) as Array<{ conflict_id: string; proposal_id: string; abs_path: string }>
    const stale: Array<{ conflict_id: string; proposal_id: string; abs_path: string }> = []
    for (const row of staleRows) {
      if ((await this.ops.statFile(row.abs_path)) === null) stale.push(row)
    }
    if (stale.length > 0) {
      const resolve = this.db.prepare("UPDATE conflicts SET resolved = 1, strategy = 'skipFile' WHERE id = ?")
      const exclude = this.db.prepare("UPDATE proposals SET status = 'excluded', conflict_id = NULL WHERE id = ?")
      withTransaction(this.db, () => {
        for (const row of stale) {
          resolve.run(row.conflict_id)
          exclude.run(row.proposal_id)
        }
      })
      for (const row of stale) unresolved.delete(row.proposal_id)
    }

    // DC-06：同一 targetPath 同一时刻只允许一条未完成建议占用；排序后保留第一条。
    const groups = new Map<string, string[]>()
    for (const row of rows) {
      const key = foldPath(row.target_path)
      const list = groups.get(key) ?? []
      list.push(row.proposal_id)
      groups.set(key, list)
    }
    const duplicated = new Set<string>()
    for (const ids of groups.values()) {
      for (const id of ids.slice(1)) duplicated.add(id)
    }

    const existingByProposal = new Map<string, { size: number; mtimeMs: number } | null>()
    const sourceExists = new Map<string, boolean>()
    for (const row of rows) {
      if (unresolved.has(row.proposal_id)) continue
      existingByProposal.set(row.proposal_id, await this.ops.statFile(row.target_path))
      sourceExists.set(row.proposal_id, (await this.ops.statFile(row.abs_path)) !== null)
    }

    const insertConflict = this.db.prepare(
      `INSERT INTO conflicts
       (id, task_id, proposal_id, target_path, existing_size, existing_mtime_ms, strategy, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
    )
    const linkConflict = this.db.prepare("UPDATE proposals SET status = 'conflict', conflict_id = ? WHERE id = ?")
    const createdAt = new Date().toISOString()
    const createdIds: string[] = []

    withTransaction(this.db, () => {
      for (const row of rows) {
        if (unresolved.has(row.proposal_id)) continue
        // 源文件已不在原位 = 已执行/已移走，不能再按"目标存在"判定冲突。
        if (sourceExists.get(row.proposal_id) === false) continue
        const existing = existingByProposal.get(row.proposal_id) ?? null
        const isDuplicate = duplicated.has(row.proposal_id)
        if (existing === null && !isDuplicate) continue

        const conflictId = randomUUID()
        insertConflict.run(
          conflictId,
          taskId,
          row.proposal_id,
          row.target_path,
          existing?.size ?? null,
          existing === null ? null : Math.round(existing.mtimeMs),
          createdAt,
        )
        linkConflict.run(conflictId, row.proposal_id)
        createdIds.push(conflictId)
      }
    })

    // BR-20：冲突策略为 rename 时自动改名解决；skip / ask 留给冲突清单人工处理。
    if (createdIds.length > 0 && this.getSettings().conflictPolicy === 'rename') {
      for (const conflictId of createdIds) {
        await this.autoResolveKeepBoth(taskId, conflictId)
      }
    }

    return { created: createdIds.length, unresolved: this.countUnresolvedConflicts(taskId) }
  }

  /**
   * BR-20 / BR-21：自动改名解决冲突（只写数据库，BR-01）。
   * 自动改名失败时保留冲突待人工处理，不猜测文件系统事实（DC-07）。
   */
  private async autoResolveKeepBoth(taskId: string, conflictId: string): Promise<void> {
    const row = this.findConflict(taskId, conflictId)
    if (!row || row.resolved === 1) return
    const task = this.requireTask(taskId)
    const scopes = task.rangeRoots.map((scope) => scope.path)
    try {
      assertWritableTarget(dirname(row.target_path), scopes, task.exclusions, this.policy)
      const newTarget = await this.uniqueTargetPath(taskId, row.target_path)
      withTransaction(this.db, () => {
        this.db
          .prepare("UPDATE conflicts SET resolved = 1, strategy = 'keepBoth', target_path = ? WHERE id = ?")
          .run(newTarget, conflictId)
        this.db
          .prepare("UPDATE proposals SET target_path = ?, status = 'pending', conflict_id = NULL WHERE id = ?")
          .run(newTarget, row.proposal_id)
      })
    } catch (error) {
      if (!isDomainError(error)) throw error
    }
  }

  /** FR-08：读取冲突清单；未处理的排前面（按创建时间、源路径稳定排序）。 */
  listConflicts(taskId: string): ConflictPage {
    this.requireTask(taskId)
    const rows = this.db
      .prepare(`${CONFLICT_SELECT} WHERE c.task_id = ? ORDER BY c.resolved, c.created_at, f.abs_path`)
      .all(taskId) as unknown as ConflictJoinRow[]
    return { items: rows.map(mapConflictRow), nextCursor: null }
  }

  /**
   * FR-08 / BR-02：处理单个冲突，只改建议层（BR-01）。
   *
   * - skipFile：建议标记 excluded，不再参与执行；
   * - keepBoth：按 BR-21 生成 `原名 (n).扩展名`，建议回到 pending 等待确认；
   * - replace：当前版本拒绝（BR-03 不允许覆盖/删除既有文件），返回 E_FEATURE_DISABLED。
   *
   * 若目标文件在用户处理前已消失，按文件系统事实把冲突标记为已解决、建议回到 pending（DC-07）。
   */
  async resolveConflict(taskId: string, conflictId: string, input: ResolveConflictInput): Promise<ConflictItem> {
    const task = this.requireTask(taskId)
    const row = this.findConflict(taskId, conflictId)
    if (!row) {
      throw new DomainError('E_TASK_NOT_FOUND', '冲突不存在或不属于该任务', { taskId, conflictId })
    }
    if (row.resolved === 1) {
      throw new DomainError('E_TASK_STATE_INVALID', '该冲突已处理', { conflictId })
    }
    if (task.status !== 'ready') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许处理冲突`, {
        status: task.status,
      })
    }

    const strategy = input.strategy
    if (strategy !== 'keepBoth' && strategy !== 'skipFile' && strategy !== 'replace') {
      throw new DomainError('E_INVALID_ARGUMENT', '未知的冲突策略', { strategy })
    }
    if (strategy === 'replace') {
      throw new DomainError(
        'E_FEATURE_DISABLED',
        '替换会覆盖既有文件（违反 BR-03），当前版本请选择“保留两份并改名”或“跳过该文件”',
        { conflictId, strategy },
      )
    }

    const existing = await this.ops.statFile(row.target_path)
    if (existing === null) {
      withTransaction(this.db, () => {
        this.db.prepare('UPDATE conflicts SET resolved = 1 WHERE id = ?').run(conflictId)
        this.db
          .prepare("UPDATE proposals SET status = 'pending', conflict_id = NULL WHERE id = ?")
          .run(row.proposal_id)
      })
      return mapConflictRow(this.findConflictOrThrow(taskId, conflictId))
    }

    if (strategy === 'skipFile') {
      withTransaction(this.db, () => {
        this.db.prepare("UPDATE conflicts SET resolved = 1, strategy = 'skipFile' WHERE id = ?").run(conflictId)
        this.db
          .prepare("UPDATE proposals SET status = 'excluded', conflict_id = NULL WHERE id = ?")
          .run(row.proposal_id)
      })
      return mapConflictRow(this.findConflictOrThrow(taskId, conflictId))
    }

    // keepBoth：保留两份并改名（BR-02 默认选项，BR-21 命名模板）。
    const scopes = task.rangeRoots.map((scope) => scope.path)
    assertWritableTarget(dirname(row.target_path), scopes, task.exclusions, this.policy)
    const newTarget = await this.uniqueTargetPath(taskId, row.target_path)
    withTransaction(this.db, () => {
      this.db
        .prepare("UPDATE conflicts SET resolved = 1, strategy = 'keepBoth', target_path = ? WHERE id = ?")
        .run(newTarget, conflictId)
      this.db
        .prepare("UPDATE proposals SET target_path = ?, status = 'pending', conflict_id = NULL WHERE id = ?")
        .run(newTarget, row.proposal_id)
    })
    return mapConflictRow(this.findConflictOrThrow(taskId, conflictId))
  }

  private findConflict(taskId: string, conflictId: string): ConflictJoinRow | undefined {
    return this.db
      .prepare(`${CONFLICT_SELECT} WHERE c.id = ? AND c.task_id = ?`)
      .get(conflictId, taskId) as unknown as ConflictJoinRow | undefined
  }

  private findConflictOrThrow(taskId: string, conflictId: string): ConflictJoinRow {
    const row = this.findConflict(taskId, conflictId)
    if (!row) {
      throw new DomainError('E_INTERNAL', '冲突记录丢失', { taskId, conflictId })
    }
    return row
  }

  /** BR-21：按设置里的命名模板生成不冲突路径（占位符 {name}/{n}/{ext}）。 */
  private async uniqueTargetPath(taskId: string, targetPath: string): Promise<string> {
    const dir = dirname(targetPath)
    const parsed = parse(targetPath)
    const template = this.getSettings().renameTemplate
    const usedRows = this.db
      .prepare("SELECT target_path FROM proposals WHERE task_id = ? AND status != 'excluded'")
      .all(taskId) as Array<{ target_path: string }>
    const used = new Set(usedRows.map((row) => foldPath(row.target_path)))

    for (let index = 1; index < 10_000; index += 1) {
      const fileName = template
        .replaceAll('{name}', parsed.name)
        .replaceAll('{n}', String(index))
        .replaceAll('{ext}', parsed.ext)
      // 模板是用户可编辑的，非法文件名字符统一替换，避免生成 Windows 不接受的路径。
      const safeName = fileName.replace(/[\\/:*?"<>|]/g, '_')
      const candidate = join(dir, safeName)
      if (used.has(foldPath(candidate))) continue
      if ((await this.ops.statFile(candidate)) !== null) continue
      return candidate
    }
    throw new DomainError('E_INTERNAL', '无法生成不冲突的文件名', { targetPath })
  }

  private countUnresolvedConflicts(taskId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS total FROM conflicts WHERE task_id = ? AND resolved = 0')
      .get(taskId) as { total: number } | undefined
    return row?.total ?? 0
  }

  /** FR-07：批量修改建议。只写数据库（BR-01），被拒项带错误码返回（BR-11）。 */
  patchProposals(taskId: string, operations: ProposalOperation[]): PatchResult {
    const task = this.requireTask(taskId)
    if (task.status !== 'ready' && task.status !== 'authorized') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许修改建议`, {
        status: task.status,
      })
    }

    const scopes = task.rangeRoots.map((scope) => scope.path)
    const rejected: PatchRejection[] = []
    let applied = 0

    withTransaction(this.db, () => {
      for (const operation of operations) {
        for (const proposalId of operation.proposalIds) {
          try {
            const outcome = this.applyOperation(task, scopes, operation, proposalId)
            if (outcome) applied += 1
          } catch (error) {
            if (!isDomainError(error)) throw error
            rejected.push({ proposalId, code: error.code, message: error.message })
          }
        }
      }
    })

    return { applied, rejected, counts: this.countProposals(taskId) }
  }

  private applyOperation(
    task: Task,
    scopes: readonly string[],
    operation: ProposalOperation,
    proposalId: string,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT p.id AS id, p.status AS status, p.target_path AS target_path, f.abs_path AS abs_path
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE p.id = ? AND p.task_id = ?`,
      )
      .get(proposalId, task.id) as { id: string; status: string; target_path: string; abs_path: string } | undefined
    if (!row) {
      throw new DomainError('E_INVALID_ARGUMENT', '建议不存在或不属于该任务', { proposalId })
    }

    switch (operation.op) {
      case 'setTarget': {
        // 入参是目标目录；若调用方直接给了完整文件路径也接受。
        const fileName = basename(row.abs_path)
        const targetDir =
          basename(operation.targetPath).toLowerCase() === fileName.toLowerCase()
            ? dirname(operation.targetPath)
            : operation.targetPath
        assertWritableTarget(targetDir, scopes, task.exclusions, this.policy)
        const fullTarget = join(targetDir, fileName)
        if (foldPath(fullTarget) === foldPath(row.target_path)) return false
        this.db
          .prepare(`UPDATE proposals SET target_path = ?, topic = ?, reason = ?, conflict_id = NULL,
                    status = CASE WHEN status = 'conflict' THEN 'pending' ELSE status END WHERE id = ?`)
          .run(fullTarget, basename(targetDir), '目标目录由用户指定', proposalId)
        // 原目标的未决冲突已失效，新目标经过正常的同名检测（BR-02）。
        this.db
          .prepare('DELETE FROM conflicts WHERE proposal_id = ? AND resolved = 0')
          .run(proposalId)
        return true
      }
      case 'confirm': {
        if (row.status === 'excluded') {
          throw new DomainError('E_TASK_STATE_INVALID', '已排除的建议不能直接确认', { proposalId })
        }
        if (row.status === 'conflict') {
          // BR-02：同名冲突必须先处理，不能直接确认后靠执行阶段撞墙。
          throw new DomainError('E_NAME_CONFLICT', '存在同名冲突，处理冲突后才能确认', { proposalId })
        }
        this.db.prepare("UPDATE proposals SET status = 'confirmed' WHERE id = ?").run(proposalId)
        return true
      }
      case 'unconfirm': {
        this.db.prepare("UPDATE proposals SET status = 'pending' WHERE id = ?").run(proposalId)
        return true
      }
      case 'exclude': {
        this.db.prepare("UPDATE proposals SET status = 'excluded' WHERE id = ?").run(proposalId)
        return true
      }
      case 'rename': {
        throw new DomainError('E_FEATURE_DISABLED', '智能重命名属于 P1，当前版本未启用')
      }
      default: {
        throw new DomainError('E_INVALID_ARGUMENT', '未知的操作类型')
      }
    }
  }

  /**
   * FR-09 / FR-10：执行已确认的建议。
   *
   * 每条建议走 MoveTransaction（prepare → 文件操作 → applied → 复核 → committed）。
   * 单任务单执行：executing 状态下再次调用返回 E_TASK_BUSY（BR-10）。
   */
  async execute(taskId: string, options: ExecuteOptions = {}): Promise<ExecutionReportDto> {
    const task = this.requireTask(taskId)
    if (task.status === 'executing') {
      throw new DomainError('E_TASK_BUSY', '该任务正在执行中', { taskId })
    }
    if (task.status !== 'ready') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许执行`, { status: task.status })
    }

    // BR-02：存在未决冲突时显式阻断，避免用户以为整批都执行了（冲突项不会被静默跳过）。
    const unresolvedConflicts = this.countUnresolvedConflicts(taskId)
    if (unresolvedConflicts > 0) {
      throw new DomainError('E_NAME_CONFLICT', '仍有未处理的文件名冲突，请先处理冲突', {
        count: unresolvedConflicts,
      })
    }

    // BR-23 / D-03：单批上限来自设置项 maxBatch（100~10000，默认 2000），超限拆批由调用方分批。
    const maxBatch = this.getSettings().maxBatch
    const limit = Math.min(Math.max(options.limit ?? maxBatch, 1), maxBatch)
    const rows = this.db
      .prepare(
        `SELECT p.id AS proposal_id, p.target_path AS target_path, f.abs_path AS from_path
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE p.task_id = ? AND p.status = 'confirmed'
           AND NOT EXISTS (
             SELECT 1 FROM execution_items e
             WHERE e.task_id = p.task_id AND e.proposal_id = p.id AND e.result = 'success'
           )
         ORDER BY f.abs_path
         LIMIT ?`,
      )
      .all(taskId, limit) as Array<{ proposal_id: string; target_path: string; from_path: string }>

    if (rows.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '没有已确认的建议，无法执行')
    }

    this.setStatus(taskId, 'executing', null)
    const executionId = randomUUID()
    const items: ExecutionItemDto[] = []
    const scopes = task.rangeRoots.map((scope) => scope.path)
    const transaction = new MoveTransaction(this.db, this.ops, this.journal, {
      beforeApply: ({ toPath }) => this.assertDestinationDirectory(task, scopes, dirname(toPath)),
    })

    for (const row of rows) {
      try {
        const outcome = await transaction.run({
          taskId,
          proposalId: row.proposal_id,
          fromPath: row.from_path,
          toPath: row.target_path,
          executionId,
          op: 'move',
        })
        items.push({
          id: outcome.executionItemId,
          proposalId: row.proposal_id,
          fromPath: row.from_path,
          toPath: row.target_path,
          result: outcome.result,
          errorCode: outcome.errorCode,
          message: outcome.message,
        })
      } catch (error) {
        if (!isDomainError(error)) throw error
        // 源文件在预检阶段就不可用（未进入日志阶段），记为失败并继续（BR-11）。
        items.push({
          id: randomUUID(),
          proposalId: row.proposal_id,
          fromPath: row.from_path,
          toPath: row.target_path,
          result: 'failed',
          errorCode: error.code,
          message: error.message,
        })
      }
    }

    const success = items.filter((item) => item.result === 'success').length
    const failed = items.length - success
    const status = failed === 0 ? 'completed' : 'partially_failed'
    const stats: TaskStats = {
      ...task.stats,
      executed: task.stats.executed + success,
      failed: task.stats.failed + failed,
    }
    // D-03 拆批：还有已确认建议时任务保持 ready，便于调用方继续下一批（不重复执行成功项）。
    const remainingConfirmed = (
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM proposals p
           WHERE p.task_id = ? AND p.status = 'confirmed'
             AND NOT EXISTS (
               SELECT 1 FROM execution_items e
               WHERE e.task_id = p.task_id AND e.proposal_id = p.id
             )`,
        )
        .get(taskId) as { n: number }
    ).n
    const taskStatus = remainingConfirmed > 0 ? 'ready' : status
    this.db
      .prepare('UPDATE tasks SET status = ?, stats = ?, finished_at = ? WHERE id = ?')
      .run(taskStatus, JSON.stringify(stats), remainingConfirmed > 0 ? null : new Date().toISOString(), taskId)

    return { executionId, taskId, status, counts: { success, failed }, items }
  }

  /**
   * FR-10 / P06：只重试某批次里的失败项（成功项不重复执行）。
   * 失败的 execution_items 保留原样，重试会生成新的批次与新的 execution_items。
   */
  async retryExecution(taskId: string, executionId: string, options: ExecuteOptions = {}): Promise<ExecutionReportDto> {
    const task = this.requireTask(taskId)
    if (task.status === 'executing') throw new DomainError('E_TASK_BUSY', '该任务正在执行中', { taskId })
    if (task.status !== 'partially_failed' && task.status !== 'completed') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许重试`, { status: task.status })
    }

    const failedRows = this.db
      .prepare(
        `SELECT e.proposal_id AS proposal_id, p.target_path AS target_path, f.abs_path AS from_path
         FROM execution_items e
         JOIN proposals p ON p.id = e.proposal_id
         JOIN files f ON f.id = p.file_id
         WHERE e.task_id = ? AND e.execution_id = ? AND e.result = 'failed' AND p.status = 'confirmed'
         ORDER BY f.abs_path`,
      )
      .all(taskId, executionId) as Array<{ proposal_id: string; target_path: string; from_path: string }>

    if (failedRows.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '该批次没有可重试的失败项（或建议已不在确认状态）')
    }

    const maxBatch = this.getSettings().maxBatch
    const limit = Math.min(Math.max(options.limit ?? failedRows.length, 1), maxBatch)
    const rows = failedRows.slice(0, limit)

    this.setStatus(taskId, 'executing', null)
    const newExecutionId = randomUUID()
    const items: ExecutionItemDto[] = []
    const scopes = task.rangeRoots.map((scope) => scope.path)
    const transaction = new MoveTransaction(this.db, this.ops, this.journal, {
      beforeApply: ({ toPath }) => this.assertDestinationDirectory(task, scopes, dirname(toPath)),
    })

    for (const row of rows) {
      try {
        const outcome = await transaction.run({
          taskId,
          proposalId: row.proposal_id,
          fromPath: row.from_path,
          toPath: row.target_path,
          executionId: newExecutionId,
          op: 'move',
        })
        items.push({
          id: outcome.executionItemId,
          proposalId: row.proposal_id,
          fromPath: row.from_path,
          toPath: row.target_path,
          result: outcome.result,
          errorCode: outcome.errorCode,
          message: outcome.message,
        })
      } catch (error) {
        if (!isDomainError(error)) throw error
        items.push({
          id: randomUUID(),
          proposalId: row.proposal_id,
          fromPath: row.from_path,
          toPath: row.target_path,
          result: 'failed',
          errorCode: error.code,
          message: error.message,
        })
      }
    }

    const success = items.filter((item) => item.result === 'success').length
    const failed = items.length - success
    const status = failed === 0 ? 'completed' : 'partially_failed'
    const stats: TaskStats = {
      ...task.stats,
      executed: task.stats.executed + success,
      failed: task.stats.failed + failed,
    }
    this.db
      .prepare('UPDATE tasks SET status = ?, stats = ?, finished_at = ? WHERE id = ?')
      .run(status, JSON.stringify(stats), new Date().toISOString(), taskId)

    return { executionId: newExecutionId, taskId, status, counts: { success, failed }, items }
  }

  /** 启动恢复：按 ADR-002 §5 判定未决事务，结果写回日志。 */
  async recover(): Promise<RecoveryResult> {
    return new RecoveryService(this.ops, this.journal).run()
  }

  /**
   * P1 重复检测：按「大小 → sha256」分组，只产出建议，不移动/删除/合并（BR-03）。
   * 只对同尺寸的候选文件做哈希，避免全盘哈希。
   */
  async detectDuplicates(taskId: string): Promise<DuplicatePage> {
    this.requireTask(taskId)
    const rows = this.db
      .prepare('SELECT id, abs_path, size, mtime_ms FROM files WHERE task_id = ? ORDER BY size, abs_path')
      .all(taskId) as unknown as Array<{ id: string; abs_path: string; size: number; mtime_ms: number }>

    const bySize = new Map<number, typeof rows>()
    for (const row of rows) {
      const list = bySize.get(row.size) ?? []
      list.push(row)
      bySize.set(row.size, list)
    }

    let hashedFiles = 0
    const groups: DuplicateGroup[] = []
    for (const [size, candidates] of bySize) {
      if (candidates.length < 2 || size <= 0) continue
      const byHash = new Map<string, typeof candidates>()
      for (const row of candidates) {
        let hash: string
        try {
          hash = await this.ops.hashFile(row.abs_path)
        } catch {
          continue
        }
        hashedFiles += 1
        const list = byHash.get(hash) ?? []
        list.push(row)
        byHash.set(hash, list)
      }
      for (const [hash, files] of byHash) {
        if (files.length < 2) continue
        groups.push({
          size,
          hash,
          totalBytes: size * files.length,
          files: files.map((file) => ({
            fileId: file.id,
            name: basename(file.abs_path),
            path: file.abs_path,
            modifiedAt: new Date(file.mtime_ms).toISOString(),
          })),
        })
      }
    }

    groups.sort((a, b) => b.totalBytes - a.totalBytes)
    return {
      groups,
      scannedFiles: rows.length,
      hashedFiles,
      note: '只列出内容相同的候选，不会自动删除或合并；请自行确认后手动处理（BR-03）。',
    }
  }

  /**
   * FR-11 / FR-12：撤销一次执行批次。
   *
   * BR-09：撤销前逐个比对内容哈希，被修改或被占用的项标 notRecoverable，绝不覆盖。
   * D-02：超出撤销窗口直接拒绝；同一批次只允许撤销一次。
   */
  async revert(taskId: string, options: RevertOptions): Promise<RevertReportDto> {
    const task = this.requireTask(taskId)
    if (task.status !== 'completed' && task.status !== 'partially_failed') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许撤销`, { status: task.status })
    }

    const rows = this.db
      .prepare(
        `SELECT id, proposal_id, from_path, to_path, finished_at
         FROM execution_items
         WHERE task_id = ? AND execution_id = ? AND result = 'success'
         ORDER BY finished_at`,
      )
      .all(taskId, options.executionId) as Array<{
      id: string
      proposal_id: string
      from_path: string
      to_path: string
      finished_at: string | null
    }>

    if (rows.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '该批次没有可撤销的成功项', { executionId: options.executionId })
    }

    for (const row of rows) {
      const already = this.db
        .prepare('SELECT result FROM revert_items WHERE execution_item_id = ? LIMIT 1')
        .get(row.id) as { result: string } | undefined
      if (already) {
        throw new DomainError('E_TASK_STATE_INVALID', '该批次已经撤销过，不允许重复撤销', { executionItemId: row.id })
      }
    }

    const hours = this.readUndoWindowHours()
    const finishedTimes = rows
      .map((row) => (row.finished_at ? Date.parse(row.finished_at) : Number.NaN))
      .filter((value) => Number.isFinite(value))
    const oldest = finishedTimes.length > 0 ? Math.min(...finishedTimes) : Date.now()
    if (Date.now() - oldest > hours * 3600_000) {
      throw new DomainError('E_UNDO_WINDOW_EXPIRED', `已超过 ${hours} 小时撤销窗口`)
    }

    const mode = options.mode ?? 'all'
    const revertId = randomUUID()
    const startedAt = new Date().toISOString()
    this.db
      .prepare(
        'INSERT INTO revert_runs (id, task_id, execution_id, mode, result, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(revertId, taskId, options.executionId, mode, 'running', startedAt, null)

    const transaction = new MoveTransaction(this.db, this.ops, this.journal)
    const items: RevertItemDto[] = []

    for (const row of rows) {
      const precheck = await this.precheckRevert(row)
      if (precheck) {
        items.push({
          executionItemId: row.id,
          result: mode === 'recoverableOnly' ? 'skipped' : 'notRecoverable',
          reason: precheck.reason,
          code: precheck.code,
        })
        continue
      }

      try {
        const outcome = await transaction.run({
          taskId,
          proposalId: row.proposal_id,
          fromPath: row.to_path,
          toPath: row.from_path,
          executionId: revertId,
          op: 'revertMove',
        })
        items.push({
          executionItemId: row.id,
          result: outcome.result === 'success' ? 'reverted' : 'failed',
          reason: outcome.message,
          code: outcome.errorCode,
        })
      } catch (error) {
        if (!isDomainError(error)) throw error
        items.push({ executionItemId: row.id, result: 'failed', reason: error.message, code: error.code })
      }
    }

    const revertedCount = items.filter((item) => item.result === 'reverted').length
    const result: RevertReportDto['result'] =
      revertedCount === items.length ? 'completed' : revertedCount > 0 ? 'partially_completed' : 'failed'

    this.db
      .prepare('UPDATE revert_runs SET result = ?, finished_at = ? WHERE id = ?')
      .run(result, new Date().toISOString(), revertId)
    // SRS 5.4：completed / partially_failed → reverted（执行撤销后）；逐项结果在 revert_items 里。
    this.db
      .prepare("UPDATE tasks SET status = 'reverted', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), taskId)
    const insertItem = this.db.prepare(
      'INSERT INTO revert_items (id, revert_run_id, execution_item_id, result, reason, code) VALUES (?, ?, ?, ?, ?, ?)',
    )
    for (const item of items) {
      insertItem.run(randomUUID(), revertId, item.executionItemId, item.result, item.reason, item.code)
    }

    return { revertId, taskId, result, items }
  }

  private async precheckRevert(row: {
    id: string
    from_path: string
    to_path: string
  }): Promise<{ reason: string; code: string } | null> {
    const current = await this.ops.statFile(row.to_path)
    if (current === null) {
      return { reason: '目标文件已不存在，无法撤销', code: 'E_TASK_STATE_INVALID' }
    }
    const original = await this.ops.statFile(row.from_path)
    if (original !== null) {
      return { reason: '原位置已被占用，不覆盖', code: 'E_NAME_CONFLICT' }
    }
    const committed = this.db
      .prepare(
        "SELECT content_hash FROM journal WHERE execution_item_id = ? AND state = 'committed' ORDER BY seq DESC LIMIT 1",
      )
      .get(row.id) as { content_hash: string | null } | undefined
    if (committed?.content_hash) {
      const hash = await this.ops.hashFile(row.to_path)
      if (hash !== committed.content_hash) {
        return { reason: '文件内容在执行后被修改，不可恢复', code: 'E_UNDO_CONFLICT' }
      }
    }
    return null
  }

  /* ---------------- 本机模型 Provider（ADR-004） ---------------- */

  /**
   * 探测本机 OpenAI 兼容服务（Ollama / LM Studio / llama.cpp），供设置页一键接入。
   *
   * 只允许回环地址：只读模型列表，不发送任何用户文件（BR-08 的本地同构约束）。
   * 探测失败不抛错，返回 reachable=false 与原因，避免把「本机没装模型」当成异常。
   */
  async discoverLocalModels(input: { baseUrls?: string[] } = {}): Promise<ModelDiscovery> {
    const raw = Array.isArray(input.baseUrls) && input.baseUrls.length > 0 ? input.baseUrls : [...DEFAULT_LOCAL_ENDPOINTS]
    const endpoints: string[] = []
    for (const value of raw) {
      const baseUrl = String(value).trim().replace(/\/+$/, '')
      if (!isLocalUrl(baseUrl)) {
        throw new DomainError('E_INVALID_ARGUMENT', '只能探测本机端点（localhost / 127.0.0.1 / ::1）', { baseUrl })
      }
      if (!endpoints.includes(baseUrl)) endpoints.push(baseUrl)
    }

    const candidates = await Promise.all(
      endpoints.map(async (baseUrl) => {
        const started = Date.now()
        try {
          const supervisor = this.modelSupervisor({ baseUrl, model: '', apiKey: 'local' })
          const models = (await supervisor.listModels(1500)).filter((name) => !isCloudModelName(name))
          return { baseUrl, reachable: true, models, latencyMs: Date.now() - started, error: null }
        } catch (error) {
          return {
            baseUrl,
            reachable: false,
            models: [],
            latencyMs: Date.now() - started,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }),
    )

    const reachable = candidates.filter((entry) => entry.reachable && entry.models.length > 0)
    return {
      candidates,
      note:
        reachable.length === 0
          ? '未发现可用的本机模型。请启动 Ollama 或 LM Studio，并确认至少下载了一个本机模型。'
          : `发现 ${reachable.length} 个本机服务；选定端点与模型后保存，即可让本地模型参与整理建议（探测只读模型列表，不发送文件）。`,
    }
  }

  /** 读取模型配置；缺省为 rules，不联网。 */
  private storedModelConfig(): ModelConfig {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'model_config'").get() as
      | { value: string }
      | undefined
    if (!row) return { ...DEFAULT_MODEL_CONFIG }
    try {
      const parsed = JSON.parse(row.value) as Partial<ModelConfig>
      if (parsed.mode === 'cloud') return { ...DEFAULT_MODEL_CONFIG }
      return {
        mode: parsed.mode === 'local' ? 'local' : 'rules',
        provider: 'openai-compatible',
        baseUrl: typeof parsed.baseUrl === 'string' && parsed.baseUrl ? parsed.baseUrl : DEFAULT_MODEL_CONFIG.baseUrl,
        model: typeof parsed.model === 'string' && parsed.model ? parsed.model : DEFAULT_MODEL_CONFIG.model,
        cloudConsent: false,
      }
    } catch {
      return { ...DEFAULT_MODEL_CONFIG }
    }
  }

  private saveModelConfig(config: ModelConfig): void {
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('model_config', ?)")
      .run(JSON.stringify(config))
  }

  /** 读取并解密 API Key；没有或解密失败时返回 null（不把密文当明文用）。 */
  private storedApiKey(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'model_api_key'").get() as
      | { value: string }
      | undefined
    if (!row) return null
    try {
      return this.secrets.decrypt(row.value)
    } catch {
      return null
    }
  }

  /** FR-17 / ADR-004：查询模型配置（永远不返回明文 key）。 */
  getModelConfig(): ModelConfig & { hasKey: boolean; maskedKey: string | null } {
    const config = this.storedModelConfig()
    const key = this.storedApiKey()
    return {
      ...config,
      hasKey: key !== null,
      maskedKey: key === null ? null : `••••${key.slice(-4)}`,
    }
  }

  /** 修改模型配置：当前只启用本地规则和本地服务（ADR-004）。 */
  patchModelConfig(patch: Partial<ModelConfig>): ModelConfig & { hasKey: boolean; maskedKey: string | null } {
    const current = this.storedModelConfig()
    const merged: ModelConfig = { ...current, ...patch, provider: 'openai-compatible', cloudConsent: false }
    if (!['rules', 'local', 'cloud'].includes(merged.mode)) throw new DomainError('E_INVALID_ARGUMENT', '模型模式非法')
    if (merged.mode === 'cloud' || (merged.mode === 'local' && isCloudModelName(merged.model))) {
      throw new DomainError('E_FEATURE_DISABLED', '当前版本暂停云端模型，请选择本机已下载的模型')
    }
    if (merged.mode === 'local' && !isLocalUrl(merged.baseUrl)) {
      throw new DomainError('E_INVALID_ARGUMENT', '本地模型只允许 http://localhost 或 http://127.0.0.1（例如 Ollama: http://127.0.0.1:11434/v1）')
    }
    if (merged.model.trim() === '') throw new DomainError('E_INVALID_ARGUMENT', '模型名不能为空')
    this.saveModelConfig({ ...merged, baseUrl: merged.baseUrl.trim(), model: merged.model.trim() })
    return this.getModelConfig()
  }

  /** 本地模型不强制 Key（Ollama 等可留空）；云端必须有 Key。 */
  private effectiveApiKey(config: ModelConfig): string | null {
    const stored = this.storedApiKey()
    if (stored !== null) return stored
    return config.mode === 'local' ? 'local' : null
  }

  /** ADR-004：保存 API Key（加密后落库；只返回掩码）。 */
  setModelKey(apiKey: string): { maskedKey: string } {
    if (!this.secrets.available()) {
      throw new DomainError('E_FEATURE_DISABLED', '本机安全存储不可用，无法保存 API Key')
    }
    const value = apiKey.trim()
    if (value.length < 8 || /\s/.test(value)) {
      throw new DomainError('E_INVALID_ARGUMENT', 'API Key 至少 8 位且不能包含空白字符')
    }
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('model_api_key', ?)")
      .run(this.secrets.encrypt(value))
    return { maskedKey: `••••${value.slice(-4)}` }
  }

  clearModelKey(): void {
    this.db.prepare("DELETE FROM settings WHERE key = 'model_api_key'").run()
  }

  /** 测试连接：只发一个 ping，不发送任何用户文件内容（本地模型不需要云端同意）。 */
  async testModel(): Promise<ModelTestResult> {
    const config = this.storedModelConfig()
    if (config.mode === 'rules') {
      throw new DomainError('E_FEATURE_DISABLED', '当前是本地规则模式，未启用模型；请先保存模型配置')
    }
    if (!this.modelEnabled()) {
      throw new DomainError('E_FEATURE_DISABLED', '当前模型配置无法用于本机推理')
    }
    const apiKey = this.effectiveApiKey(config)
    if (apiKey === null) throw new DomainError('E_MODEL_UNAVAILABLE', '未配置 API Key', {})
    const supervisor = this.modelSupervisor({ baseUrl: config.baseUrl, model: config.model, apiKey })
    return supervisor.test()
  }

  /** 发送预览：列出将要发送的字段样例（仅文件名/相对路径/片段，不含正文与绝对路径）。 */
  previewModelPayload(taskId?: string): { items: ModelFilePayload[]; note: string } {
    const targetTask =
      taskId ??
      (this.db.prepare('SELECT task_id FROM proposals ORDER BY rowid DESC LIMIT 1').get() as
        | { task_id: string }
        | undefined)?.task_id
    if (!targetTask) {
      return { items: [], note: '还没有可预览的建议；先完成一次扫描。' }
    }
    const rows = this.db
      .prepare(
        `SELECT f.abs_path AS abs_path, f.rel_path AS rel_path, f.file_type AS file_type, p.snippet AS snippet
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE p.task_id = ? ORDER BY f.abs_path LIMIT 5`,
      )
      .all(targetTask) as unknown as Array<{ abs_path: string; rel_path: string; file_type: string; snippet: string }>
    return {
      items: rows.map((row) => ({
        fileName: basename(row.abs_path),
        relPath: row.rel_path,
        fileType: row.file_type,
        snippet: row.snippet ?? '',
      })),
      note: '本机推理可使用文件名、相对路径、类型和有限正文片段。',
    }
  }

  /**
   * 模型分类的歧义闸门：只把本地判不准的文件交给模型（纯计算、零 IO）。
   *
   * 判定口径见 classify.ts：未命中 / 规则冲突必送；置信不足且缺少正文证据时才送。
   */
  private ambiguousFiles(
    files: readonly ScannedFile[],
    snippets?: Map<string, SnippetResult>,
  ): Array<{ file: ScannedFile; analysis: RuleMatchAnalysis }> {
    const result: Array<{ file: ScannedFile; analysis: RuleMatchAnalysis }> = []
    for (const file of files) {
      const parsed = snippets?.get(file.absPath)
      const analysis = analyzeRuleMatches(file, parsed?.snippet ?? '', parsed?.note ?? null)
      if (analysis.isAmbiguous) result.push({ file, analysis })
    }
    return result
  }

  /**
   * 缓存键 = 模型输入摘要（prompt 版本 + 模型身份 + 文件名/相对路径/类型/片段）。
   *
   * 不含绝对路径与密钥；不读文件、不算内容哈希（NFR-P-10）；改名或换模型会自然失效。
   */
  private modelCacheKey(config: ModelConfig, file: ScannedFile, snippet: string): string {
    const material = JSON.stringify([
      CLASSIFY_PROMPT_VERSION,
      config.provider,
      config.baseUrl,
      config.model,
      basename(file.absPath),
      file.relPath,
      file.fileType,
      snippet.slice(0, 800),
    ])
    return createHash('sha256').update(material, 'utf8').digest('hex')
  }

  /** 读缓存；payload 校验失败时删除该行并视为未命中（BR-07：只接受合法结构）。 */
  private readModelCache(cacheKey: string): Classification | null {
    try {
      const row = this.db
        .prepare('SELECT payload FROM model_cache WHERE cache_key = ? AND prompt_version = ?')
        .get(cacheKey, CLASSIFY_PROMPT_VERSION) as { payload: string } | undefined
      if (!row) return null
      const parsed = JSON.parse(row.payload) as Partial<Classification>
      const tiers = new Set(['high', 'medium', 'low'])
      const valid =
        typeof parsed.subdir === 'string' &&
        normalizeCategoryName(parsed.subdir) === parsed.subdir &&
        typeof parsed.confidenceTier === 'string' &&
        tiers.has(parsed.confidenceTier) &&
        Array.isArray(parsed.keywords)
      if (!valid) {
        this.db.prepare('DELETE FROM model_cache WHERE cache_key = ?').run(cacheKey)
        return null
      }
      return {
        subdir: parsed.subdir!,
        topic: typeof parsed.topic === 'string' ? parsed.topic : null,
        keywords: parsed.keywords!.filter((value): value is string => typeof value === 'string').slice(0, 8),
        snippet: '',
        confidenceTier: parsed.confidenceTier as Classification['confidenceTier'],
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      }
    } catch {
      return null
    }
  }

  /** 写缓存：只存已校验结果，不存正文与路径；失败不影响主流程。 */
  private writeModelCache(cacheKey: string, classification: Classification): void {
    try {
      this.db
        .prepare(
          'INSERT OR REPLACE INTO model_cache (cache_key, prompt_version, payload, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(
          cacheKey,
          CLASSIFY_PROMPT_VERSION,
          JSON.stringify({
            subdir: classification.subdir,
            topic: classification.topic,
            keywords: classification.keywords,
            confidenceTier: classification.confidenceTier,
            reason: classification.reason,
          }),
          new Date().toISOString(),
        )
    } catch {
      // 缓存写入失败不阻塞分类：结果仍会写入建议层。
    }
  }

  /** 容量上限：最多保留 limit 行，超出按创建时间淘汰；失败不阻塞扫描。 */
  private pruneModelCache(limit = 20_000): void {
    try {
      this.db
        .prepare(
          `DELETE FROM model_cache WHERE cache_key NOT IN (
             SELECT cache_key FROM model_cache ORDER BY created_at DESC LIMIT ?
           )`,
        )
        .run(limit)
    } catch {
      // 清理失败不阻塞扫描。
    }
  }

  /**
   * 扫描阶段的可选模型增强：从「全部文件」改为「歧义子集」。
   *
   * 顺序：本地规则分析 → 歧义筛选 → 缓存命中 → 只请求缓存未命中的歧义文件
   *（≤100 个、20/批、片段 ≤800 字）→ 合并结果。
   * 模型失败只放弃本次新请求，缓存命中的结果继续有效（E06）。
   */
  private async prepareSemanticPlan(
    task: Task,
    supervisor: ModelSupervisor,
    entries: Array<{ file: ScannedFile; snippet: string }>,
    control?: ScanControl,
  ): Promise<SemanticPlan> {
    const result: SemanticPlan = { matches: [], groups: [] }
    const embedTexts = supervisor.embedTexts
    if (!embedTexts) return result
    const candidates = entries.flatMap(({ file, snippet }, index) => {
      if (snippet.trim().length < 40) return []
      return [{ index, kind: extname(file.absPath).toLowerCase(), text: `${basename(file.absPath)}\n${snippet}` }]
    })
    // 小批任务直接分类，避免额外加载向量模型。
    if (candidates.length < 32) return result
    try {
      const model = pickEmbeddingModel(await supervisor.listModels(1500))
      if (!model) return result
      const scopes = task.rangeRoots.map((scope) => scope.path)
      const rows = this.db.prepare(
        `SELECT f.abs_path, p.target_path, p.snippet FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE p.status = 'confirmed' AND length(p.snippet) >= 40 AND p.task_id <> ?
         ORDER BY p.rowid DESC LIMIT 200`,
      ).all(task.id) as Array<{ abs_path: string; target_path: string; snippet: string }>
      const examples: SemanticExample[] = []
      for (const row of rows) {
        const scope = scopes.find((path) => isWithin(row.abs_path, path))
        if (!scope) continue
        const targetDir = dirname(row.target_path)
        if (foldFilesystemPath(dirname(targetDir)) !== foldFilesystemPath(scope)) continue
        try {
          assertWritableTarget(row.abs_path, scopes, task.exclusions, this.policy)
        } catch {
          continue
        }
        const category = normalizeCategoryName(basename(targetDir))
        if (!category || category === UNCLASSIFIED_GROUP) continue
        examples.push({ category, kind: extname(row.abs_path).toLowerCase(), text: `${basename(row.abs_path)}\n${row.snippet}` })
      }
      const embed = async (items: Array<{ text: string }>) => {
        const vectors: number[][] = []
        for (let offset = 0; offset < items.length; offset += 32) {
          await control?.checkpoint()
          vectors.push(...await embedTexts(model, items.slice(offset, offset + 32).map((item) => item.text)))
        }
        return vectors
      }
      const exampleVectors = await embed(examples)
      for (let offset = 0; offset < candidates.length; offset += 512) {
        const window = candidates.slice(offset, offset + 512)
        const vectors = await embed(window)
        const plan = await planSemanticClassification(window, examples, [...vectors, ...exampleVectors])
        result.matches.push(...plan.matches.map(({ index, category }) => ({ index: window[index]!.index, category })))
        result.groups.push(...plan.groups.map((group) => group.map((index) => window[index]!.index)))
      }
    } catch (error) {
      if (error instanceof ScanAbortError) throw error
    }
    return result
  }

  private async classifyWithModel(
    task: Task,
    files: ScannedFile[],
    failures: Map<string, string>,
    control?: ScanControl,
    snippets?: Map<string, SnippetResult>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<Map<string, Classification>> {
    const config = this.storedModelConfig()
    if (!this.modelEnabled(config)) return new Map()
    const apiKey = this.effectiveApiKey(config)
    if (apiKey === null) throw new DomainError('E_MODEL_UNAVAILABLE', '未配置 API Key', {})

    const ambiguous = this.ambiguousFiles(files, snippets)
    const result = new Map<string, Classification>()
    onProgress?.(0, ambiguous.length)
    if (ambiguous.length === 0) return result

    const scopes = task.rangeRoots.map((scope) => scope.path)
    const weakPurpose = new Set(ambiguous.filter(({ analysis }) => analysis.ambiguityReasons.includes('weak-purpose'))
      .map(({ file }) => file.absPath))
    const additionalCategories = new Map<string, string>()
    const directoryChecks = new Map<string, Promise<boolean>>()
    const accept = async (file: ScannedFile, classification: Classification): Promise<Classification | null> => {
      const category = normalizeCategoryName(classification.subdir)
      if (!category) return null
      const root = this.pickScopeRoot(file.absPath, scopes)
      const target = join(root, category)
      const key = foldFilesystemPath(target)
      let check = directoryChecks.get(key)
      if (!check) {
        check = this.assertDestinationDirectory(task, scopes, target).then(() => true, () => false)
        directoryChecks.set(key, check)
      }
      if (!await check) return null
      const categoryKey = process.platform === 'win32' ? category.toLowerCase() : category
      const subdir = additionalCategories.get(categoryKey) ?? category
      const isNew = !CLASSIFICATION_SUBDIRS.has(subdir)
      if (isNew) additionalCategories.set(categoryKey, subdir)
      const confirmationNote = '模型建议的新目录，待用户确认'
      const pdfWithoutText = classification.snippet === '' && extname(file.absPath).toLowerCase() === '.pdf'
      const accepted: Classification = {
        ...classification,
        subdir,
        topic: isNew ? subdir : classification.topic,
        confidenceTier: subdir === UNCLASSIFIED_GROUP || pdfWithoutText ? 'low'
          : (isNew || weakPurpose.has(file.absPath)) && classification.confidenceTier === 'high'
            ? 'medium' : classification.confidenceTier,
        reason: isNew && !classification.reason.endsWith(confirmationNote)
          ? `${classification.reason}；${confirmationNote}` : classification.reason,
      }
      result.set(file.absPath, accepted)
      return accepted
    }

    const pending: Array<{ file: ScannedFile; key: string; snippet: string }> = []
    for (const { file } of ambiguous) {
      await control?.checkpoint()
      const snippet = snippets?.get(file.absPath)?.snippet ?? ''
      const key = this.modelCacheKey(config, file, snippet)
      const cached = this.readModelCache(key)
      if (cached !== null && await accept(file, { ...cached, snippet })) {
        continue
      }
      pending.push({ file, key, snippet })
    }
    onProgress?.(result.size, ambiguous.length)
    if (pending.length === 0) return result

    const supervisor = this.modelSupervisor({ baseUrl: config.baseUrl, model: config.model, apiKey })
    const semantic = await this.prepareSemanticPlan(task, supervisor, pending, control)
    const resolved = new Set<number>()
    for (const { index, category } of semantic.matches) {
      const entry = pending[index]!
      const accepted = await accept(entry.file, {
        subdir: category, topic: category, keywords: [], snippet: entry.snippet, confidenceTier: 'medium',
        reason: '本地语义匹配到已确认的同类型文件，请复核',
      })
      if (accepted) resolved.add(index)
    }
    const held = new Set(semantic.groups.flatMap((group) => group.slice(2)))

    // ADR-004 §1.4：每批最多 20 项。
    const BATCH = 20
    // 保持短文本批量吞吐，避免长片段挤占模型用于理解任务和输出编号的上下文。
    const MAX_BATCH_TEXT = 2400
    // 并行批次数：本机服务可并行推理时，「几十份不确定文件」从串行等待降为 1~2 个批次耗时。
    const CONCURRENCY = 3
    const cacheHits = result.size
    let processed = 0
    let connectionLost = false
    const runBatch = async (batch: Array<{ file: ScannedFile; key: string; snippet: string }>): Promise<void> => {
      await control?.checkpoint()
      try {
        const suggestions = await supervisor.classify(
          batch.map((entry) => ({
            fileName: basename(entry.file.absPath),
            relPath: entry.file.relPath,
            fileType: entry.file.fileType,
            snippet: entry.snippet.slice(0, 800),
          })),
          undefined,
          [...additionalCategories.values()].slice(-30),
        )
        // 优先按短编号回填，兼容旧模型的文件名和完整位置回退。
        if (suggestions.length > batch.length) {
          throw new ModelRequestError('模型返回的条目数多于请求', 'output')
        }
        const byName = new Map<string, ModelSuggestion[]>()
        const byIndex = new Map<number, ModelSuggestion | null>()
        for (const suggestion of suggestions) {
          if (suggestion.fileIndex !== undefined) {
            if (suggestion.fileIndex >= 1 && suggestion.fileIndex <= batch.length) {
              byIndex.set(suggestion.fileIndex, byIndex.has(suggestion.fileIndex) ? null : suggestion)
            }
            continue
          }
          if (!suggestion.fileName) continue
          const queue = byName.get(suggestion.fileName) ?? []
          queue.push(suggestion)
          byName.set(suggestion.fileName, queue)
        }
        const numbered = suggestions.some((item) => item.fileIndex !== undefined)
        const positionalOnly = !numbered && byName.size === 0 && suggestions.length === batch.length
        await Promise.all(batch.map(async (entry, index) => {
          const fileName = basename(entry.file.absPath)
          const suggestion = numbered ? byIndex.get(index + 1)
            : byName.get(fileName)?.shift() ?? (positionalOnly ? suggestions[index] : undefined)
          if (!suggestion) {
            failures.set(entry.file.absPath, '本地模型未返回可对应的分类条目')
            return
          }
          const classification = toClassification(suggestion, entry.snippet)
          const accepted = await accept(entry.file, classification)
          if (accepted) this.writeModelCache(entry.key, accepted)
          else failures.set(entry.file.absPath, '本地模型建议的目录未通过校验')
        }))
      } catch (error) {
        // 服务失联时停止排队，单批超时或输出错误继续处理其余候选（E06）。
        if (error instanceof ScanAbortError) throw error
        let reason = '本地模型请求失败'
        const failure = modelRequestFailure(error)
        if (failure) {
          switch (failure.kind) {
            case 'network': connectionLost = true; reason = '本地模型服务连接失败'; break
            case 'timeout': reason = '本地模型请求超时'; break
            case 'http': reason = `本地模型服务返回 HTTP ${failure.status}`; break
            case 'output': reason = '本地模型返回的分类格式无效'; break
          }
        }
        for (const { file } of batch) {
          if (!result.has(file.absPath)) failures.set(file.absPath, reason)
        }
      } finally {
        processed += batch.length
        onProgress?.(Math.min(cacheHits + processed, ambiguous.length), ambiguous.length)
      }
    }

    const runBatches = async (entries: typeof pending) => {
      const batches: Array<typeof pending> = []
      let batch: typeof pending = []
      let textLength = 0
      for (const entry of entries) {
        const length = entry.snippet.length + entry.file.relPath.length + basename(entry.file.absPath).length
        if (batch.length === BATCH || (batch.length > 0 && textLength + length > MAX_BATCH_TEXT)) {
          batches.push(batch)
          batch = []
          textLength = 0
        }
        batch.push(entry)
        textLength += length
      }
      if (batch.length > 0) batches.push(batch)
      let next = 0
      const run = async () => {
        while (!connectionLost && next < batches.length) {
          await runBatch(batches[next++]!)
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, run))
      for (const { file } of batches.slice(next).flat()) {
        failures.set(file.absPath, '本地模型服务连接失败，未发送分类请求')
      }
    }
    onProgress?.(cacheHits, ambiguous.length)
    await runBatches(pending.filter((_, index) => !held.has(index) && !resolved.has(index)))

    const remaining: typeof pending = []
    for (const [first, second, ...members] of semantic.groups) {
      await control?.checkpoint()
      const one = result.get(pending[first!]!.file.absPath)
      const two = result.get(pending[second!]!.file.absPath)
      const agreement = one && two && one.subdir === two.subdir && one.subdir !== UNCLASSIFIED_GROUP &&
        one.confidenceTier !== 'low' && two.confidenceTier !== 'low'
      for (const index of members) {
        const entry = pending[index]!
        const accepted = agreement && await accept(entry.file, {
          subdir: one.subdir, topic: one.subdir, keywords: [], snippet: entry.snippet, confidenceTier: 'medium',
          reason: '本地语义分组，两份代表文件分类一致，请复核',
        })
        if (accepted) processed += 1
        else remaining.push(entry)
      }
    }
    if (held.size > 0) onProgress?.(Math.min(cacheHits + processed, ambiguous.length), ambiguous.length)
    await runBatches(remaining)

    this.pruneModelCache()
    return result
  }

  /** FR-06：模型归纳主题和单级用途名称，目录层级由应用按范围构造。 */
  private async buildCategoryTree(
    task: Task,
    files: ScannedFile[],
    modelMap: Map<string, Classification>,
    snippets: Map<string, SnippetResult>,
    control: ScanControl,
  ): Promise<CategoryTree> {
    const tree: CategoryTree = { placements: new Map(), unplaced: new Set(), usedFallback: false }
    const config = this.storedModelConfig()
    if (!this.modelEnabled(config)) return tree
    const apiKey = this.effectiveApiKey(config)
    if (apiKey === null) return tree
    const supervisor = this.modelSupervisor({ baseUrl: config.baseUrl, model: config.model, apiKey })
    if (!supervisor.groupCategories) return tree

    const scopes = task.rangeRoots.map((scope) => scope.path)
    const byCategory = new Map<string, CategorySummary & { roots: Map<string, number> }>()
    for (let index = 0; index < files.length; index += 1) {
      if (index % INSERT_BATCH === 0) {
        await yieldToMain()
        await control.checkpoint()
      }
      const file = files[index]!
      const parsed = snippets.get(file.absPath)
      const classification = modelMap.get(file.absPath) ?? this.adapter.classify(file, parsed?.snippet ?? '', parsed?.note ?? null)
      const { subdir } = classification
      if (subdir === UNCLASSIFIED_GROUP || normalizeCategoryName(subdir) !== subdir) continue
      const categoryKey = process.platform === 'win32' ? subdir.toLowerCase() : subdir
      const root = this.pickScopeRoot(file.absPath, scopes)
      const summary = byCategory.get(categoryKey) ?? { subdir, count: 0, roots: new Map<string, number>() }
      summary.count += 1
      summary.roots.set(root, (summary.roots.get(root) ?? 0) + 1)
      byCategory.set(categoryKey, summary)
    }

    const categories = [...byCategory.values()].sort((a, b) => b.count - a.count || a.subdir.localeCompare(b.subdir, 'zh-CN'))
    const topics = new Map<string, string>()
    const checkedDirs = new Map<string, Promise<boolean>>()
    const history = new Map<string, Map<string, string>>()
    const leavesByParent = new Map<string, Map<string, CategoryLeaf>>()
    const previousTopic = (root: string, subdir: string): string | undefined => {
      let known = history.get(root)
      if (!known) {
        known = this.readExecutedTopics(task.id, root)
        history.set(root, known)
      }
      return known.get(foldFilesystemPath(join(root, subdir)))
    }
    const checkDirectory = (target: string): Promise<boolean> => {
      const key = foldFilesystemPath(target)
      let check = checkedDirs.get(key)
      if (!check) {
        check = this.assertDestinationDirectory(task, scopes, target).then(() => true, () => false)
        checkedDirs.set(key, check)
      }
      return check
    }
    let canRequestTopics = categories.length > 1
    const pageSize = 20
    for (let offset = 0; offset < categories.length; offset += pageSize) {
      await control.checkpoint()
      const page = categories.slice(offset, offset + pageSize)
      const summaries = page.map(({ subdir, count }) => ({ subdir, count }))
      const groupings: CategoryGrouping[] = []
      if (canRequestTopics) {
        try {
          groupings.push(...await supervisor.groupCategories(summaries, [...topics.values()].slice(-24)))
        } catch (error) {
          if (error instanceof ScanAbortError) throw error
          const kind = modelRequestFailure(error)?.kind
          if (kind === 'network' || kind === 'config') {
            canRequestTopics = false
          }
        }
      }
      await control.checkpoint()

      // 已有安全历史路径时直接沿用，其他遗漏的类别再让模型补一次。
      const grouped = new Set(groupings.map(({ categoryIndex }) => categoryIndex))
      const missing: Array<{ summary: CategorySummary; index: number }> = []
      if (groupings.length > 0) {
        for (const [index, summary] of summaries.entries()) {
          if (grouped.has(index + 1)) continue
          for (const root of page[index]!.roots.keys()) {
            const previous = previousTopic(root, summary.subdir)
            if (!previous || !await checkDirectory(join(root, previous, summary.subdir))) {
              missing.push({ summary, index: index + 1 })
              break
            }
          }
        }
      }
      if (missing.length > 0) {
        await control.checkpoint()
        const knownTopics = [...new Set([...topics.values(), ...groupings.map(({ topic }) => topic)])].slice(-24)
        try {
          const recovered = await supervisor.groupCategories(missing.map(({ summary }) => summary), knownTopics)
          for (const grouping of recovered) {
            const source = missing[grouping.categoryIndex - 1]
            if (source) groupings.push({ ...grouping, categoryIndex: source.index })
          }
        } catch (error) {
          if (error instanceof ScanAbortError) throw error
          const kind = modelRequestFailure(error)?.kind
          if (kind === 'network' || kind === 'config') {
            canRequestTopics = false
          }
        }
        await control.checkpoint()
      }

      const byIndex = new Map<number, CategoryGrouping | null>()
      for (const item of groupings) {
        if (Number.isInteger(item.categoryIndex) && item.categoryIndex >= 1 && item.categoryIndex <= page.length) {
          byIndex.set(item.categoryIndex, byIndex.has(item.categoryIndex) ? null : item)
        }
      }
      for (let index = 0; index < page.length; index += 1) {
        await control.checkpoint()
        const grouping = byIndex.get(index + 1)
        const topic = normalizeCategoryName(grouping?.topic)
        const subdir = normalizeCategoryName(grouping?.subdir)
        const source = page[index]!
        const topicKey = topic ? foldFilesystemPath(topic) : ''
        const canonicalTopic = topic ? topics.get(topicKey) ?? topic : null
        const modelLeaf = subdir && foldFilesystemPath(subdir) !== topicKey ? subdir : source.subdir
        const hasModelTree = canonicalTopic && canonicalTopic !== UNCLASSIFIED_GROUP &&
          subdir && subdir !== UNCLASSIFIED_GROUP && foldFilesystemPath(modelLeaf) !== topicKey
        for (const [root, count] of source.roots) {
          await control.checkpoint()
          const sourceKey = foldFilesystemPath(join(root, source.subdir))
          const previous = previousTopic(root, source.subdir)
          let placement: CategoryPlacement | undefined
          // 保持用户在同一目录确认过的主题。默认大类可以由新的模型建议替换。
          if (previous && !DEFAULT_CATEGORY_TOPICS.includes(previous) && foldFilesystemPath(previous) !== topicKey) {
            const targetDir = join(root, previous, source.subdir)
            if (await checkDirectory(targetDir)) placement = { targetDir, topic: previous, fallback: 'history' }
          }
          if (!placement && hasModelTree && canonicalTopic) {
            const targetDir = join(root, canonicalTopic, modelLeaf)
            if (await checkDirectory(targetDir)) placement = { targetDir, topic: canonicalTopic }
          }
          if (!placement) {
            for (const parent of new Set([previous, ...DEFAULT_CATEGORY_TOPICS])) {
              if (!parent || foldFilesystemPath(parent) === foldFilesystemPath(source.subdir)) continue
              const targetDir = join(root, parent, source.subdir)
              if (!await checkDirectory(targetDir)) continue
              placement = { targetDir, topic: parent, fallback: parent === previous ? 'history' : 'default' }
              break
            }
          }
          if (!placement) {
            tree.unplaced.add(sourceKey)
            continue
          }
          if (placement.fallback) tree.usedFallback = true
          tree.placements.set(sourceKey, placement)
          if (placement.fallback !== 'default') topics.set(foldFilesystemPath(placement.topic), placement.topic)
          const parent = dirname(placement.targetDir)
          const targetKey = foldFilesystemPath(placement.targetDir)
          const leaves = leavesByParent.get(parent) ?? new Map<string, CategoryLeaf>()
          const entry = leaves.get(targetKey) ?? { name: basename(placement.targetDir), count: 0, sourceKeys: [] }
          entry.count += count
          entry.sourceKeys.push(sourceKey)
          leaves.set(targetKey, entry)
          leavesByParent.set(parent, leaves)
        }
      }
    }
    await this.compactCategoryLeaves(tree.placements, leavesByParent, task, scopes, control)
    return tree
  }

  /** 同一授权根内成功执行过的两级分类，可用于 E06 降级。 */
  private readExecutedTopics(taskId: string, root: string): Map<string, string> {
    const rows = this.db.prepare(`
      SELECT e.to_path FROM execution_items e
      WHERE e.result = 'success' AND e.task_id <> ?
        AND e.task_id IN (SELECT task_id FROM scope_items WHERE path = ? COLLATE NOCASE)
      ORDER BY e.rowid DESC LIMIT 2000
    `).all(taskId, root) as unknown as Array<{ to_path: string }>
    const topics = new Map<string, string>()
    const rootKey = foldFilesystemPath(root)
    for (const { to_path: target } of rows) {
      const leafDir = dirname(target)
      const parentDir = dirname(leafDir)
      if (foldFilesystemPath(dirname(parentDir)) !== rootKey) continue
      const topic = normalizeCategoryName(basename(parentDir))
      const leaf = normalizeCategoryName(basename(leafDir))
      if (!topic || !leaf || topic === UNCLASSIFIED_GROUP || leaf === UNCLASSIFIED_GROUP ||
        foldFilesystemPath(topic) === foldFilesystemPath(leaf)) continue
      const key = foldFilesystemPath(join(root, leaf))
      if (!topics.has(key)) topics.set(key, topic)
    }
    return topics
  }

  /** 少量文件按已有用途的共同名称合并，保留各自的分类依据。 */
  private async compactCategoryLeaves(
    placements: Map<string, CategoryPlacement>,
    leavesByParent: Map<string, Map<string, CategoryLeaf>>,
    task: Task,
    scopes: readonly string[],
    control: ScanControl,
  ): Promise<void> {
    for (const [parent, leaves] of leavesByParent) {
      const families = new Map<string, CategoryLeaf[]>()
      for (const entry of leaves.values()) {
        const prefix = entry.name.match(/^\p{Script=Han}{2}/u)?.[0]
        if (!prefix) continue
        const family = families.get(prefix) ?? []
        family.push(entry)
        families.set(prefix, family)
      }
      for (const [prefix, family] of families) {
        if (family.length < 3 || family.some(({ count }) => count > 2)) continue
        if (family.reduce((total, { count }) => total + count, 0) > 8) continue

        const sharedLeaf = family.find(({ name }) => family.every((entry) => entry.name.startsWith(name)))
        const name = sharedLeaf?.name ?? prefix
        const parentName = basename(parent)
        const leaf = foldFilesystemPath(parentName) === foldFilesystemPath(name) ? `${prefix}资料` : name
        const targetDir = join(parent, leaf)
        await control.checkpoint()
        try {
          await this.assertDestinationDirectory(task, scopes, targetDir)
        } catch (error) {
          if (!isDomainError(error)) throw error
          continue
        }
        for (const { sourceKeys } of family) {
          for (const key of sourceKeys) {
            const placement = placements.get(key)!
            placements.set(key, { ...placement, targetDir, compacted: true })
          }
        }
      }
    }
  }

  /** 旧配置或失效端点均按规则分类（BR-08）。 */
  private modelEnabled(config = this.storedModelConfig()): boolean {
    return config.mode === 'local' && isLocalUrl(config.baseUrl) && !isCloudModelName(config.model)
  }

  /* ---------------- 查找与索引（FR-13、FR-14） ---------------- */

  /** FR-13：为授权目录建立/重建检索索引（只读文件，不移动或修改任何内容）。 */
  async buildIndex(input: IndexBuildInput = { roots: [] }): Promise<IndexPage> {
    const roots = Array.isArray(input.roots) ? input.roots : []
    if (roots.length === 0) throw new DomainError('E_INVALID_ARGUMENT', '至少选择一个目录')
    const items: IndexInfo[] = []

    for (const raw of roots) {
      const root = resolve(raw)
      if (isHardProtected(root, this.policy)) {
        throw new DomainError('E_PATH_PROTECTED', '受保护目录不能建立索引', { root })
      }
      const info = await stat(root).catch(() => null)
      if (info === null) throw new DomainError('E_PERMISSION_DENIED', '目录不可读', { root })
      if (!info.isDirectory()) throw new DomainError('E_INVALID_ARGUMENT', '索引目标必须是目录', { root })

      const walk = await walkRoot(root, {
        includeTypes: ['document', 'archive', 'image', 'video', 'other'],
        exclusions: emptyExclusions(),
        policy: this.policy,
        skipProjectRoots: true,
        maxFiles: 100_000,
      })
      if (walk.files.length >= 100_000) {
        throw new DomainError('E_INDEX_LIMIT_EXCEEDED', '索引超过 10 万条上限（D-04）', {
          root,
          count: walk.files.length,
        })
      }

      const now = new Date().toISOString()
      const indexId = rootId(root)
      const docs: Array<{
        id: string
        path: string
        name: string
        fileType: string
        size: number
        mtimeMs: number
        snippet: string
        tokens: string
      }> = []

      for (const file of walk.files) {
        const name = basename(file.absPath)
        let snippet = ''
        if (isTextDocument(name) && file.size <= 1_048_576) {
          try {
            // 只保留 400 字片段用于结果核验，不复制文件正文（NFR-S-05）。
            snippet = normalizeSnippet(await readFile(file.absPath, 'utf8'))
          } catch {
            snippet = ''
          }
        }
        docs.push({
          id: randomUUID(),
          path: file.absPath,
          name,
          fileType: file.fileType,
          size: file.size,
          mtimeMs: Math.round(file.mtimeMs),
          snippet,
          tokens: `${name} ${snippet}`.toLowerCase().slice(0, 8000),
        })
      }

      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO index_docs
         (id, root, path, name, file_type, size, mtime_ms, snippet, tokens, updated_at, stale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      )
      withTransaction(this.db, () => {
        this.db.prepare('DELETE FROM index_docs WHERE root = ?').run(root)
        for (const doc of docs) {
          insert.run(
            doc.id,
            root,
            doc.path,
            doc.name,
            doc.fileType,
            doc.size,
            doc.mtimeMs,
            doc.snippet,
            doc.tokens,
            now,
          )
        }
      })

      items.push({
        indexId,
        roots: [root],
        status: 'ready',
        documentCount: docs.length,
        updatedAt: now,
        error: null,
      })
    }
    return { items }
  }

  /** FR-13：索引状态（每个授权根一条）。 */
  listIndexes(): IndexPage {
    const rows = this.db
      .prepare('SELECT root, COUNT(*) AS total, MAX(updated_at) AS updated FROM index_docs GROUP BY root ORDER BY root')
      .all() as unknown as Array<{ root: string; total: number; updated: string }>
    return {
      items: rows.map((row) => ({
        indexId: rootId(row.root),
        roots: [row.root],
        status: 'ready' as const,
        documentCount: row.total,
        updatedAt: row.updated,
        error: null,
      })),
    }
  }

  /** FR-17 / NFR-S-07：清除索引（只删索引数据，不触碰用户文件，BR-03）。 */
  deleteIndex(indexId: string): void {
    const rows = this.db.prepare('SELECT DISTINCT root FROM index_docs').all() as unknown as Array<{ root: string }>
    const target = rows.find((row) => rootId(row.root) === indexId)
    if (!target) throw new DomainError('E_TASK_NOT_FOUND', '索引不存在', { indexId })
    this.db.prepare('DELETE FROM index_docs WHERE root = ?').run(target.root)
  }

  /** FR-13 / FR-14：检索（已整理记录或已授权索引目录）。只读，不产生写入。 */
  async search(input: SearchInput): Promise<SearchResponse> {
    const started = Date.now()
    const query = String(input.query ?? '').trim()
    if (query === '') throw new DomainError('E_INVALID_ARGUMENT', '搜索词不能为空')
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
    const tokens = tokenizeQuery(query)
    const scope = input.scope?.type === 'index' ? 'index' : 'records'
    const candidates: Array<{ item: SearchItem; score: number }> = []
    let note = '范围：已整理记录'

    if (scope === 'index') {
      const roots = (input.scope.roots ?? []).map((root) => resolve(root))
      const where = roots.length > 0 ? `WHERE root IN (${roots.map(() => '?').join(',')})` : ''
      const rows = this.db
        .prepare(`SELECT * FROM index_docs ${where} LIMIT 50000`)
        .all(...(roots as never[])) as unknown as IndexDocRow[]
      note =
        rows.length === 0
          ? '该范围尚未建立索引，不可检索（请先建立索引）'
          : `范围：索引（${roots.length > 0 ? roots.length : '全部'} 个目录）`
      for (const row of rows) {
        const score = scoreText(`${row.name} ${row.path} ${row.tokens} ${row.snippet}`, tokens)
        if (score <= 0) continue
        const stale = (await this.ops.statFile(row.path)) === null
        candidates.push({
          score,
          item: {
            fileId: row.id,
            name: row.name,
            path: row.path,
            snippet: row.snippet,
            type: row.file_type,
            size: row.size,
            modifiedAt: new Date(row.mtime_ms).toISOString(),
            stale,
            actions: ['viewTaskHistory'],
          },
        })
      }
    } else {
      const rows = this.db
        .prepare(
          `SELECT f.id AS id, f.abs_path AS path, f.size AS size, f.mtime_ms AS mtime, f.file_type AS file_type,
                  p.snippet AS snippet, p.keywords AS keywords, p.reason AS reason
           FROM files f LEFT JOIN proposals p ON p.file_id = f.id
           LIMIT 50000`,
        )
        .all() as unknown as Array<{
        id: string
        path: string
        size: number
        mtime: number
        file_type: string
        snippet: string | null
        keywords: string | null
        reason: string | null
      }>
      for (const row of rows) {
        const name = basename(row.path)
        const score = scoreText(
          `${name} ${row.path} ${row.keywords ?? ''} ${row.snippet ?? ''} ${row.reason ?? ''}`,
          tokens,
        )
        if (score <= 0) continue
        const stale = (await this.ops.statFile(row.path)) === null
        candidates.push({
          score,
          item: {
            fileId: row.id,
            name,
            path: row.path,
            snippet: row.snippet || row.reason || '',
            type: row.file_type,
            size: row.size,
            modifiedAt: new Date(row.mtime).toISOString(),
            stale,
            actions: ['viewTaskHistory'],
          },
        })
      }
    }

    candidates.sort((a, b) => b.score - a.score)
    const items = candidates.slice(0, limit).map((candidate) => candidate.item)
    return {
      items,
      tookMs: Date.now() - started,
      staleCount: items.filter((item) => item.stale).length,
      note,
    }
  }

  /**
   * FR-15：导出变更清单（CSV / JSONL）。只含路径、状态、原因与时间，不含正文（PM-03）。
   * 保存位置由主进程的系统对话框决定，这里只负责生成内容。
   */
  exportChangeList(taskId: string, format: 'csv' | 'jsonl' = 'csv'): ChangeListExport {
    this.requireTask(taskId)
    const { items: batches } = this.listExecutions(taskId)
    const rows = batches.flatMap((batch) =>
      batch.items.map((item) => ({
        batch: String(batch.executionId).slice(0, 8),
        finishedAt: batch.finishedAt ?? '',
        fileName: basename(item.fromPath),
        fromPath: item.fromPath,
        toPath: item.toPath,
        result: item.result === 'success' ? '成功' : '失败',
        errorCode: item.errorCode ?? '',
        message: item.message ?? '',
        revert: batch.revert ? `已撤销（${batch.revert.result}）` : '未撤销',
      })),
    )

    if (format === 'jsonl') {
      return {
        fileName: `变更清单-${taskId.slice(0, 8)}.jsonl`,
        content: rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : ''),
        rowCount: rows.length,
      }
    }

    const header = ['批次', '执行时间', '文件名', '原路径', '目标路径', '结果', '错误码', '说明', '撤销状态']
    const lines = [header.map(csvCell).join(',')]
    for (const row of rows) {
      lines.push(
        [row.batch, row.finishedAt, row.fileName, row.fromPath, row.toPath, row.result, row.errorCode, row.message, row.revert]
          .map(csvCell)
          .join(','),
      )
    }
    // BOM 让 Excel 正确识别 UTF-8；行尾用 CRLF 兼容 Windows 表格软件。
    return {
      fileName: `变更清单-${taskId.slice(0, 8)}.csv`,
      content: `\ufeff${lines.join('\r\n')}\r\n`,
      rowCount: rows.length,
    }
  }

  /** FR-17：读取设置；缺省值来自 SRS 6.2（DEFAULT_SETTINGS）。 */
  getSettings(): Settings {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'settings'").get() as
      | { value: string }
      | undefined
    let stored: Partial<Settings> = {}
    if (row) {
      try {
        stored = JSON.parse(row.value) as Partial<Settings>
      } catch {
        stored = {}
      }
    }
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      modelMode: 'local',
      exclusionRules: Array.isArray(stored.exclusionRules) ? stored.exclusionRules : [],
    }
  }

  /**
   * FR-17 / BR-20 ~ BR-27：修改设置。
   *
   * - 云端模式当前暂停（ADR-004）；
   * - 关闭受保护目录默认跳过（改为 ask）必须 confirmRisk（BR-25）；
   * - 命名模板必须保留 {name}/{n}/{ext}（BR-21）；
   * - 数值范围按 OAS SettingsPatch 校验，越界返回 E_INVALID_ARGUMENT。
   */
  patchSettings(input: SettingsPatch = {}): Settings {
    const next: Settings = { ...this.getSettings() }
    const patch = input ?? {}

    if (patch.modelMode !== undefined) {
      if (patch.modelMode !== 'local' && patch.modelMode !== 'cloud') {
        throw new DomainError('E_INVALID_ARGUMENT', '未知的模型模式', { modelMode: patch.modelMode })
      }
      if (patch.modelMode === 'cloud') {
        throw new DomainError('E_FEATURE_DISABLED', '当前版本暂停云端模式')
      }
      next.modelMode = patch.modelMode
    }

    if (patch.conflictPolicy !== undefined) {
      if (patch.conflictPolicy !== 'skip' && patch.conflictPolicy !== 'rename' && patch.conflictPolicy !== 'ask') {
        throw new DomainError('E_INVALID_ARGUMENT', '未知的冲突策略', { conflictPolicy: patch.conflictPolicy })
      }
      next.conflictPolicy = patch.conflictPolicy
    }

    if (patch.renameTemplate !== undefined) {
      const template = String(patch.renameTemplate)
      if (!template.includes('{name}') || !template.includes('{n}') || !template.includes('{ext}')) {
        throw new DomainError('E_INVALID_ARGUMENT', '命名模板必须包含 {name}、{n}、{ext}（BR-21 要求保留扩展名）', {
          renameTemplate: template,
        })
      }
      next.renameTemplate = template
    }

    if (patch.undoWindowHours !== undefined) {
      next.undoWindowHours = this.assertIntegerInRange('undoWindowHours', patch.undoWindowHours, 1, 168)
    }
    if (patch.maxBatch !== undefined) {
      next.maxBatch = this.assertIntegerInRange('maxBatch', patch.maxBatch, 100, 10_000)
    }
    if (patch.logRetentionDays !== undefined) {
      next.logRetentionDays = this.assertIntegerInRange('logRetentionDays', patch.logRetentionDays, 7, 365)
    }

    if (patch.protectedDirPolicy !== undefined) {
      if (patch.protectedDirPolicy !== 'skip' && patch.protectedDirPolicy !== 'ask') {
        throw new DomainError('E_INVALID_ARGUMENT', '未知的受保护目录策略', {
          protectedDirPolicy: patch.protectedDirPolicy,
        })
      }
      if (patch.protectedDirPolicy === 'ask' && patch.confirmRisk !== true) {
        throw new DomainError('E_FEATURE_DISABLED', '关闭“受保护目录默认跳过”需要显式确认风险（BR-25）', {
          protectedDirPolicy: patch.protectedDirPolicy,
        })
      }
      next.protectedDirPolicy = patch.protectedDirPolicy
    }

    if (patch.incrementalNotify !== undefined) {
      if (!['toast', 'queueOnly', 'off'].includes(patch.incrementalNotify)) {
        throw new DomainError('E_INVALID_ARGUMENT', '未知的增量提示方式', {
          incrementalNotify: patch.incrementalNotify,
        })
      }
      next.incrementalNotify = patch.incrementalNotify
    }

    if (patch.exclusionRules !== undefined) {
      if (!Array.isArray(patch.exclusionRules)) {
        throw new DomainError('E_INVALID_ARGUMENT', 'exclusionRules 必须是数组')
      }
      next.exclusionRules = patch.exclusionRules.map((rule) => {
        if (!rule || !['dir', 'keyword', 'extension'].includes(rule.type)) {
          throw new DomainError('E_INVALID_ARGUMENT', '未知的排除项类型', { rule })
        }
        const value = String(rule.value ?? '').trim()
        if (value === '') throw new DomainError('E_INVALID_ARGUMENT', '排除项内容不能为空', { rule })
        return { type: rule.type, value, enabled: rule.enabled !== false }
      })
    }

    withTransaction(this.db, () => {
      this.db
        .prepare(
          "INSERT INTO settings (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(JSON.stringify(next))
      // 兼容撤销窗口的单值读取路径（迁移期约束，保持两处一致）。
      this.db
        .prepare(
          "INSERT INTO settings (key, value) VALUES ('undoWindowHours', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )
        .run(String(next.undoWindowHours))
    })
    return next
  }

  private assertIntegerInRange(name: string, value: number, min: number, max: number): number {
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new DomainError('E_INVALID_ARGUMENT', `${name} 必须是 ${min}~${max} 之间的整数`, { [name]: value })
    }
    return value
  }

  private readUndoWindowHours(): number {
    return this.getSettings().undoWindowHours
  }

  /**
   * FR-15：任务列表（记录页）。
   * 按创建时间倒序，支持状态过滤；分页游标暂不实现（返回 nextCursor=null）。
   */
  listTasks(options: { status?: string; limit?: number } = {}): TaskPage {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100)
    const params: unknown[] = []
    let where = ''
    if (options.status) {
      where = 'WHERE status = ?'
      params.push(options.status)
    }
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...(params as never[]), limit) as unknown as TaskRow[]
    return { items: rows.map(mapTaskRow), nextCursor: null }
  }

  /** 读取单个执行批次（只读；不存在时 404）。 */
  getExecution(taskId: string, executionId: string): ExecutionReportDto {
    this.requireTask(taskId)
    const rows = this.db
      .prepare(
        `SELECT id, proposal_id, from_path, to_path, result, error_code
         FROM execution_items
         WHERE task_id = ? AND execution_id = ?
         ORDER BY finished_at, id`,
      )
      .all(taskId, executionId) as unknown as Array<{
      id: string
      proposal_id: string
      from_path: string
      to_path: string
      result: string
      error_code: string | null
    }>
    if (rows.length === 0) {
      throw new DomainError('E_TASK_NOT_FOUND', '执行批次不存在', { taskId, executionId })
    }
    const items: ExecutionItemDto[] = rows.map((row) => ({
      id: row.id,
      proposalId: row.proposal_id,
      fromPath: row.from_path,
      toPath: row.to_path,
      result: row.result === 'success' ? 'success' : 'failed',
      errorCode: row.error_code,
      message: null,
    }))
    const failed = items.filter((item) => item.result === 'failed').length
    return {
      executionId,
      taskId,
      status: failed > 0 ? 'partially_failed' : 'completed',
      counts: { success: items.length - failed, failed },
      items,
    }
  }

  /** 读取任务的事务日志（只读，供变更清单与审计）。 */
  listJournal(taskId: string, limit = 100): JournalPageDto {
    this.requireTask(taskId)
    const cap = Math.min(Math.max(limit, 1), 1000)
    const rows = this.db
      .prepare(
        `SELECT j.seq AS seq, j.execution_item_id AS execution_item_id, j.op AS op,
                j.from_path AS from_path, j.to_path AS to_path, j.state AS state
         FROM journal j JOIN execution_items e ON e.id = j.execution_item_id
         WHERE e.task_id = ?
         ORDER BY j.created_at, j.seq
         LIMIT ?`,
      )
      .all(taskId, cap) as unknown as Array<{
      seq: number
      execution_item_id: string
      op: string
      from_path: string
      to_path: string
      state: string
    }>
    return {
      items: rows.map((row) => ({
        seq: row.seq,
        executionItemId: row.execution_item_id,
        op: row.op,
        fromPath: row.from_path,
        toPath: row.to_path,
        state: row.state,
      })),
      nextCursor: null,
    }
  }

  /** 读取一次撤销记录（只读；不存在时 404）。 */
  getRevert(taskId: string, revertId: string): RevertReportDto {
    this.requireTask(taskId)
    const run = this.db
      .prepare('SELECT id, result FROM revert_runs WHERE id = ? AND task_id = ?')
      .get(revertId, taskId) as { id: string; result: string } | undefined
    if (!run) throw new DomainError('E_TASK_NOT_FOUND', '撤销记录不存在', { taskId, revertId })
    const rows = this.db
      .prepare('SELECT execution_item_id, result, reason, code FROM revert_items WHERE revert_run_id = ? ORDER BY rowid')
      .all(revertId) as unknown as Array<{
      execution_item_id: string
      result: string
      reason: string | null
      code: string | null
    }>
    return {
      revertId,
      taskId,
      result: run.result as RevertReportDto['result'],
      items: rows.map((row) => ({
        executionItemId: row.execution_item_id,
        result: row.result as RevertItemDto['result'],
        reason: row.reason,
        code: row.code,
      })),
    }
  }

  /**
   * FR-10 / FR-15：任务的执行批次与变更清单（含撤销记录）。
   *
   * 撤销事务自身也会写 execution_items（execution_id=revertId），这里按 revert_runs 排除，
   * 只返回真正的整理批次；撤销状态挂在对应批次上，供记录页就地撤销（BR-09）。
   */
  listExecutions(taskId: string): ExecutionBatchPage {
    this.requireTask(taskId)
    const rows = this.db
      .prepare(
        `SELECT id, proposal_id, execution_id, from_path, to_path, result, error_code, finished_at
         FROM execution_items
         WHERE task_id = ? AND execution_id IS NOT NULL
         ORDER BY finished_at, id`,
      )
      .all(taskId) as unknown as Array<{
      id: string
      proposal_id: string
      execution_id: string
      from_path: string
      to_path: string
      result: string
      error_code: string | null
      finished_at: string | null
    }>

    const revertRows = this.db
      .prepare('SELECT id, execution_id, result, finished_at FROM revert_runs WHERE task_id = ?')
      .all(taskId) as unknown as Array<{
      id: string
      execution_id: string
      result: string
      finished_at: string | null
    }>
    const revertByExecution = new Map(revertRows.map((row) => [row.execution_id, row]))
    const revertIds = new Set(revertRows.map((row) => row.id))

    const batches = new Map<string, ExecutionBatch>()
    for (const row of rows) {
      // 撤销事务自身的执行项不计入整理批次。
      if (revertIds.has(row.execution_id)) continue
      const batch =
        batches.get(row.execution_id) ??
        {
          executionId: row.execution_id,
          status: 'completed' as const,
          finishedAt: null,
          counts: { success: 0, failed: 0 },
          items: [],
          revert: null,
        }
      batch.items.push({
        id: row.id,
        proposalId: row.proposal_id,
        fromPath: row.from_path,
        toPath: row.to_path,
        result: row.result === 'success' ? 'success' : 'failed',
        errorCode: row.error_code,
        message: null,
      })
      if (row.result === 'success') batch.counts.success += 1
      else batch.counts.failed += 1
      if (row.finished_at && (batch.finishedAt === null || row.finished_at > batch.finishedAt)) {
        batch.finishedAt = row.finished_at
      }
      batches.set(row.execution_id, batch)
    }

    for (const batch of batches.values()) {
      batch.status = batch.counts.failed > 0 ? 'partially_failed' : 'completed'
      const revert = revertByExecution.get(batch.executionId)
      if (revert) {
        batch.revert = {
          revertId: revert.id,
          result: revert.result as ExecutionBatchRevert['result'],
          finishedAt: revert.finished_at,
        }
      }
    }

    const items = [...batches.values()].sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
    return { items }
  }

  /**
   * GET /v1/health：数据库真实 schema 版本 + 模型配置状态（BR-08、E06）。
   *
   * 只报告配置就绪度，不做连通性探测（health 不应因为网络抖动而阻塞或发请求）。
   * 应用版本由调用方注入，领域层不依赖 Electron。
   */
  getHealth(appVersion: string): HealthSnapshot {
    let db: HealthSnapshot['db']
    try {
      db = { ok: true, schemaVersion: readSchemaVersion(this.db) }
    } catch {
      db = { ok: false, schemaVersion: 0 }
    }

    const config = this.storedModelConfig()
    const hasKey = this.storedApiKey() !== null
    let status: HealthSnapshot['model']['status'] = 'unavailable'
    let detail: string | null = null

    if (config.mode === 'rules') {
      detail = '规则模式：未启用模型，分类由本地规则完成'
    } else if (config.mode === 'local') {
      if (!this.modelEnabled()) {
        detail = '本机端点或模型配置不可用'
      } else {
        status = 'ready'
        detail = `本机端点 ${config.baseUrl} · ${config.model}（未做连通性探测）`
      }
    }

    return {
      version: appVersion,
      db,
      model: { mode: config.mode, status, detail, hasKey },
    }
  }

  getTask(taskId: string): Task {
    return this.requireTask(taskId)
  }

  /** 供后续执行切片使用：返回未完成的说明，避免上层误以为已实现执行。 */
  getPendingScopeNote(): string {
    return this.journalNote
  }

  private requireTask(taskId: string): Task {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as TaskRow | undefined
    if (!row) throw new DomainError('E_TASK_NOT_FOUND', '任务不存在', { taskId })
    return mapTaskRow(row)
  }

  private setStatus(taskId: string, status: string, startedAt: string | null): void {
    this.db
      .prepare('UPDATE tasks SET status = ?, started_at = COALESCE(started_at, ?) WHERE id = ?')
      .run(status, startedAt, taskId)
  }

  private countProposals(taskId: string): ProposalCounts {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN status = 'confirmed' THEN 1 ELSE 0 END) AS confirmed,
           SUM(CASE WHEN status = 'excluded' THEN 1 ELSE 0 END) AS excluded,
           SUM(CASE WHEN confidence_tier = 'low' AND status = 'pending' THEN 1 ELSE 0 END) AS needReview,
           SUM(CASE WHEN status = 'conflict' THEN 1 ELSE 0 END) AS conflict
         FROM proposals WHERE task_id = ?`,
      )
      .get(taskId) as Record<string, number | null>
    return {
      total: row.total ?? 0,
      pending: row.pending ?? 0,
      confirmed: row.confirmed ?? 0,
      excluded: row.excluded ?? 0,
      needReview: row.needReview ?? 0,
      conflict: row.conflict ?? 0,
    }
  }
}

function emptyStats(): TaskStats {
  return { filesScanned: 0, proposalsTotal: 0, proposalsConfirmed: 0, executed: 0, failed: 0 }
}

function mapTaskRow(row: TaskRow): Task {
  return {
    id: row.id,
    status: row.status as Task['status'],
    rangeRoots: JSON.parse(row.range_roots) as ScopeItem[],
    includeTypes: JSON.parse(row.include_types) as FileType[],
    exclusions: JSON.parse(row.exclusions) as Exclusions,
    protectedDirPolicy: row.protected_dir_policy as 'skip' | 'ask',
    stats: JSON.parse(row.stats) as TaskStats,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  }
}

function mapProposalRow(row: ProposalRow): Proposal {
  return {
    id: row.id,
    taskId: row.task_id,
    fileId: row.file_id,
    fileName: row.file_name,
    fileType: row.file_type as FileType,
    size: row.size,
    modifiedAt: new Date(row.mtime_ms).toISOString(),
    fromPath: row.abs_path,
    targetPath: row.target_path,
    status: row.status as ProposalStatus,
    confidenceTier: row.confidence_tier as ConfidenceTier,
    keywords: JSON.parse(row.keywords) as string[],
    snippet: row.snippet,
    reason: row.reason,
    topic: row.topic,
    conflictId: row.conflict_id,
  }
}

/** CSV 单元格转义：含逗号、引号或换行时加引号，内部引号翻倍。 */
function csvCell(value: string): string {
  const text = String(value ?? '')
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** 路径比较键：Windows 下大小写不敏感，统一成小写反斜杠形式。 */
function foldPath(path: string): string {
  return path.replace(/\//g, '\\').toLowerCase()
}

/** 把模型建议转成分类结果；片段保留发送时的原文（预览可核对）。 */
function toClassification(suggestion: ModelSuggestion, snippet = ''): Classification {
  const basis = snippet ? '模型建议' : '模型建议（仅依据文件名和相对路径）'
  return {
    subdir: suggestion.subdir,
    topic: suggestion.topic,
    keywords: suggestion.keywords,
    snippet,
    confidenceTier: suggestion.confidenceTier,
    reason: suggestion.reason ? `${basis}：${suggestion.reason}` : basis,
  }
}

/** 索引 ID：目录路径的短哈希（仅用于界面识别，不参与安全判定）。 */
function rootId(root: string): string {
  return createHash('sha1').update(root.replace(/[\\/]+$/, '').toLowerCase()).digest('hex').slice(0, 12)
}

const TEXT_DOC_EXT = new Set([
  'txt', 'md', 'markdown', 'csv', 'json', 'log', 'xml', 'yaml', 'yml', 'ini', 'html', 'htm',
  'js', 'ts', 'py', 'java', 'c', 'cpp', 'cs', 'go', 'rs', 'sql',
])

function isTextDocument(name: string): boolean {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return TEXT_DOC_EXT.has(ext)
}

function normalizeSnippet(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 400)
}

/** 查询分词：英文按空白/标点切词，中文补 2-gram，避免整句匹配不到。 */
function tokenizeQuery(text: string): string[] {
  const lowered = text.toLowerCase()
  const tokens = new Set<string>()
  for (const part of lowered.split(/[\s,，。;；:：/\\|()（）[\]【】"'“”]+/)) {
    if (!part) continue
    if (/[\u4e00-\u9fff]/.test(part)) {
      if (part.length <= 2) tokens.add(part)
      for (let index = 0; index + 2 <= part.length; index += 1) tokens.add(part.slice(index, index + 2))
    } else if (part.length >= 2) {
      tokens.add(part)
    }
  }
  if (tokens.size === 0) tokens.add(lowered)
  return [...tokens].slice(0, 20)
}

function scoreText(text: string, tokens: string[]): number {
  const haystack = text.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (haystack.includes(token)) score += 1
  }
  return score
}

function mapConflictRow(row: ConflictJoinRow): ConflictItem {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    fileName: basename(row.abs_path),
    fromPath: row.abs_path,
    targetPath: row.target_path,
    existing:
      row.existing_size === null
        ? null
        : {
            size: row.existing_size,
            modifiedAt: new Date(row.existing_mtime_ms ?? 0).toISOString(),
          },
    incoming: { size: row.size, modifiedAt: new Date(row.mtime_ms).toISOString() },
    strategy: row.strategy as ConflictStrategy | null,
    resolved: row.resolved === 1,
  }
}

export { isIncludedType }
