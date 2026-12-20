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
import { access, lstat, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve } from 'node:path'
import { setImmediate as yieldToMain } from 'node:timers/promises'
import type { Database } from './db.ts'
import { withTransaction, readSchemaVersion } from './db.ts'
import { DomainError, isDomainError } from './errors.ts'
import { clearStoredApplicationData } from './application-data.ts'
import { assertWritableTarget, emptyExclusions, foldPath as foldFilesystemPath, isWithin } from './paths.ts'
import { categoryPlacementReason, correctModelTopic, modelCategoryReason, verifiedCategoryKeywords } from './category-confidence.ts'
import { assessBodyConfidence, uniqueBodyPurpose } from './body-confidence.ts'
import type { ConfirmedLeafCache } from './category-memory.ts'
import { placeCategory, resolveLocalTopic, type CategoryPlacement, type CategoryPlacementInput } from './category-placement.ts'
import { deriveCategoryRoots, pickScopeRoot } from './category-roots.ts'
import { canonicalLeaf, categoryTreeDegradation, chooseCategoryDirectory, guardModelTopic, indexCategoryGroupings, isBroadCategoryLeaf, isConcreteTopic, LEAF_TOPICS, needsCategoryReview, OTHER_TOPIC } from './category-topics.ts'
import { resolveProposalOpenPath } from './open-proposal.ts'
import { readPreview } from './content.ts'
import { foldPath, hasTargetReservation, renameExistingConflicts } from './conflict-targets.ts'
import { editProposalDestination, type ProposalDestinationRow } from './proposal-destination.ts'
import { isHardProtected, type ProtectedPolicy } from './policy.ts'
import {
  RuleBasedAdapter,
  UNCLASSIFIED_GROUP,
  analyzeRuleMatches,
  lacksDocumentEvidence,
  isIncludedType,
  resolveTargetPath,
  type Classification,
  type ModelAdapter,
  type RuleMatchAnalysis,
} from './classify.ts'
import {
  CategoryAlignmentError,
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
import { ScanAbortError, ScanControl, snapshotFiles, walkRoot } from './scan.ts'
import { planTypeFallbacks, prepareScanRecords, toClassification } from './scan-proposals.ts'
import { proposalEvidenceLog, runWithProposalEvidence } from './proposal-evidence-log.ts'
import { NodeFileOps, type FileOps } from './file-ops.ts'
import type { SnippetResult } from './content.ts'
import { collectScanSnippets } from './scan-content.ts'
import { resolveSearchResultPath, searchFiles } from './search.ts'
import { buildSearchIndex, mergeSearchExclusions, pruneExcludedIndexDocuments, rootIndexId } from './search-index.ts'
import { runTimedScan, scanTiming, timingEnabled } from './scan-timing.ts'
import { isTextLike } from '../shared/text-extract.mjs'
import { Journal } from './journal.ts'
import { MoveTransaction } from './executor.ts'
import { ATTEMPTED, EXECUTION_READY, UNATTEMPTED, executionReadyCount, executionTaskStatus, hasUnrevertedMoves, selectExecutionRows, selectRetryRows, type ExecutionRow, type ExecutionSelectionItem } from './execution-plan.ts'
import { revertExecutionItem, type RevertExecutionRow } from './revert-execution-item.ts'
import { TASK_WITH_HISTORY, TaskState, mapTaskRow, type TaskRow } from './task-state.ts'
import { RecoveryService, type RecoveryResult } from './recovery.ts'
import { listRecoveryReviews, reconcileRecoveredExecutions, resolveRecoveryReview, type RecoveryReviewInput } from './recovery-review.ts'
import type {
  ChangeListExport,
  ConfidenceTier,
  ConflictGroupAction,
  ConflictItem,
  ConflictPage,
  ConflictStrategy,
  CreateTaskInput,
  DuplicateGroup,
  DuplicatePage,
  ExecutionBatch,
  ExecutionBatchPage,
  ExecutionBatchRevert,
  RevertItemDto,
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
  ResolveConflictGroupInput,
  ResolveConflictGroupResult,
  ResolveConflictInput,
  ScanJob,
  ScanJobStats,
  ScanJobStatus,
  ScanPhase,
  ScopeItem,
  ScannedFile,
  SearchInput,
  SearchResponse,
  SearchScope,
  Settings,
  SettingsPatch,
  Task,
  TaskPage,
  TaskStats,
} from './types.ts'
import { DEFAULT_SETTINGS } from './types.ts'

const DEFAULT_INCLUDE_TYPES: FileType[] = ['document', 'archive', 'image', 'video']
const INSERT_BATCH = 500
const REVERT_EXPORT_STATUS: Record<ExecutionBatchRevert['result'], string> = {
  completed: '已撤销（completed）', partially_completed: '部分撤销', failed: '撤销失败',
}

interface ProposalRow {
  content_hash: string | null
  attempted: number
  id: string
  task_id: string
  file_id: string
  target_path: string
  keywords: string
  snippet: string
  confidence_tier: string
  confidence_evidence: string | null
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

/** 同名组一次性处理时读取的建议行。 */
interface ConflictGroupProposalRow {
  proposal_id: string
  status: ProposalStatus
  target_path: string
  abs_path: string
  move_recorded: number
}

/** 冲突查询的联表行（conflicts ⋈ proposals ⋈ files）。 */
interface ConflictJoinRow {
  original_target_path: string | null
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
         c.original_target_path, c.existing_size AS existing_size, c.existing_mtime_ms AS existing_mtime_ms,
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
  executionReady?: boolean
  limit?: number
  /** 分页游标：base64(offset)，由上一次响应返回；不传表示第一页。 */
  cursor?: string
}

export interface ExecuteOptions {
  scope?: 'all' | 'group' | 'sources' | 'categories'
  sourceRoots?: string[]
  groupPath?: string | null
  selection?: ExecutionSelectionItem[]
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

export type { RevertItemDto } from './types.ts'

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

interface CategoryTree {
  placements: Map<string, CategoryPlacement>
  unplaced: Set<string>
  usedFallback: boolean
  unmatchedLeaves: Set<string>
  grouped: boolean
}

export class TaskService {
  private readonly db: Database
  private readonly taskState: TaskState
  private readonly policy: ProtectedPolicy
  private readonly adapter: ModelAdapter
  private readonly ops: FileOps
  private readonly journal: Journal
  private readonly secrets: SecretStore
  private readonly scanTimingPath: string
  private readonly modelSupervisor: (config: {
    baseUrl: string
    model: string
    apiKey: string
  }) => ModelSupervisor
  /** FR-19：按任务保存扫描作业（内存态，不落库）。 */
  private readonly scans = new Map<string, ScanJobState>()
  private readonly activeReverts = new Set<string>()
  private indexing = false
  private activeExecutions = 0
  private maintenance = false
  private dataRevision = 0
  private recoveryReport?: RecoveryResult
  private readonly journalNote = '执行与撤销均已接入（FR-09 ~ FR-12）；撤销窗口由设置项 undoWindowHours 控制'

  constructor(
    db: Database,
    policy: ProtectedPolicy,
    adapter?: ModelAdapter,
    ops?: FileOps,
    secrets?: SecretStore,
    modelClientFactory?: (config: { baseUrl: string; model: string; apiKey: string }) => ClassificationClient,
    scanTimingPath = join(process.cwd(), 'userdata', 'scan-timing.log'),
  ) {
    this.db = db
    this.taskState = new TaskState(db)
    this.policy = policy
    this.adapter = adapter ?? new RuleBasedAdapter()
    this.ops = ops ?? new NodeFileOps()
    this.journal = new Journal(db)
    this.secrets = secrets ?? UNAVAILABLE_SECRET_STORE
    this.scanTimingPath = scanTimingPath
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
    this.assertAvailable()
    const revision = this.dataRevision
    if (!Array.isArray(input.rangeRoots) || input.rangeRoots.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '至少需要选择一个目录')
    }

    const settings = this.getSettings()
    const includeTypes = input.includeTypes ?? DEFAULT_INCLUDE_TYPES
    const exclusions = mergeSearchExclusions(settings.exclusionRules, { ...emptyExclusions(), ...input.exclusions })
    const scopes: ScopeItem[] = []

    for (const raw of input.rangeRoots) {
      const root = resolve(raw)
      await this.assertAuthorizableRoot(root)
      scopes.push({ path: root, fileCount: 0, readable: true })
    }
    this.assertAvailable()
    if (revision !== this.dataRevision) throw new DomainError('E_TASK_STATE_INVALID', '应用数据已变化，请重新选择目录')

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
      this.taskState.insertTask(task)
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
    this.assertAvailable()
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
    this.taskState.setStatus(taskId, 'scanning', new Date().toISOString())
    const run = () => runWithProposalEvidence(this.db, taskId, () => this.runScan(job))
    if (timingEnabled()) {
      const config = this.storedModelConfig()
      const endpoint = config.mode === 'local' ? config.baseUrl : process.env.OLLAMA_HOST
      const url = endpoint && (endpoint.includes('://') ? endpoint : `http://${endpoint}`)
      void runTimedScan(taskId, this.scanTimingPath, run, url && isLocalUrl(url) ? url : undefined)
    } else {
      void run()
    }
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
    const timing = scanTiming()
    timing?.setStage('enumeration')
    try {
      const task = this.requireTask(taskId)
      const allFiles: ScannedFile[] = []
      let skipped = 0
      let categoryDirs = 0
      const skipDirs = deriveCategoryRoots(this.db, task.rangeRoots.map((scope) => scope.path), task.exclusions)

      for (const scope of task.rangeRoots) {
        const result = await walkRoot(scope.path, {
          includeTypes: task.includeTypes,
          exclusions: task.exclusions,
          policy: this.policy,
          skipProjectRoots: task.protectedDirPolicy === 'skip',
          skipDirs,
          // D-04：单任务扫描上限 10 万，超过部分会被标记 truncated（不静默丢目录）。
          maxFiles: 100_000,
          checkpoint: () => job.control.checkpoint(),
          onProgress: (matched, currentDir) => {
            job.processed = matched
            job.currentPath = currentDir
          },
        })
        const files = await snapshotFiles(result.files, this.ops,
          (path) => this.scanReadPath(task, [scope.path], path), () => job.control.checkpoint())
        job.stats.failed += result.files.length - files.length
        allFiles.push(...files)
        if (result.stats.truncated) job.truncated = true
        categoryDirs += result.stats.dirsSkippedCategory
        skipped += result.stats.filesSkippedByType + result.stats.filesSkippedByExclusion + result.stats.symlinksSkipped
        skipped += result.stats.dirsSkippedProtected + result.stats.dirsSkippedProject
        job.stats.failed += result.stats.unreadableDirs
        this.db
          .prepare('UPDATE scope_items SET file_count = ? WHERE task_id = ? AND path = ?')
          .run(files.length, taskId, scope.path)
      }

      job.stats.succeeded = allFiles.length
      job.stats.skipped = skipped + categoryDirs
      timing?.setStage('placement')
      const scopes = task.rangeRoots.map((scope) => scope.path)
      const { semanticFiles, typeFallbacks } = await planTypeFallbacks(allFiles, scopes, job.control,
        (target) => this.assertDestinationDirectory(task, scopes, target))
      timing?.enumerated(allFiles.length, typeFallbacks.size)
      timing?.setStage('text')
      const snippets = await collectScanSnippets(semanticFiles, job, (path) => this.scanReadPath(task, scopes, path))

      job.phase = 'classifying'
      job.total = allFiles.length
      job.processed = 0
      job.currentPath = null

      // ADR-004：本机模型不可用时回退规则分类（E06）。
      let modelMap: Map<string, Classification> | null = null
      const modelFailures = new Map<string, string>()
      let categoryTree: CategoryTree | undefined
      const useModel = semanticFiles.length > 0 && this.modelEnabled()
      if (useModel) {
        timing?.setStage('classification')
        try {
          job.currentPath = '模型分类中…'
          modelMap = await this.classifyWithModel(task, semanticFiles, modelFailures, job.control, snippets, (done, total) => {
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
      }
      timing?.setStage('placement')
      job.currentPath = '正在归纳目录树…'
      try {
        if (semanticFiles.length) categoryTree = await this.buildCategoryTree(task, semanticFiles, modelMap ?? new Map(), snippets, job.control)
      } catch (error) {
        if (error instanceof ScanAbortError) throw error
      }
      if (useModel) {
        const treeNote = categoryTreeDegradation(categoryTree)
        if (treeNote) job.degradation = job.degradation ? `${job.degradation}；${treeNote}` : treeNote
      }

      if (categoryDirs > 0) {
        job.degradation = [job.degradation, `已跳过 ${categoryDirs} 个已分类目录`].filter(Boolean).join('；')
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
          proposalsCreated += this.persistBatch(taskId, batch, typeFallbacks, modelMap ?? undefined, snippets, modelFailures, categoryTree)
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
      this.taskState.completeScan(taskId, stats)
      job.status = 'completed'
    } catch (error) {
      if (error instanceof ScanAbortError) {
        this.discardScan(taskId)
        job.status = 'cancelled'
        return
      }
      job.status = 'failed'
      job.failure = error instanceof Error ? error.message : String(error)
      this.taskState.failScan(taskId)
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
      this.taskState.cancelScan(taskId, emptyStats())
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

  private persistBatch(
    taskId: string,
    batch: ScannedFile[],
    typeFallbacks: Awaited<ReturnType<typeof planTypeFallbacks>>['typeFallbacks'],
    modelMap?: Map<string, Classification>,
    snippets?: Map<string, SnippetResult>,
    modelFailures?: Map<string, string>,
    categoryTree?: CategoryTree,
  ): number {
    const { writeFile, writeProposal } = prepareScanRecords(this.db, taskId)
    const evidence = proposalEvidenceLog()
    const task = this.requireTask(taskId)
    const scopeRoots = task.rangeRoots.map((scope) => scope.path)

    for (const file of batch) {
      const fileId = writeFile(file)
      const typeFallback = typeFallbacks.get(file.absPath)
      if (typeFallback) {
        writeProposal(fileId, typeFallback)
        continue
      }

      const parsed = snippets?.get(file.absPath)
      const candidate = modelMap?.get(file.absPath) ?? this.classifyLocalBody(file, parsed)
      const classification: Classification = categoryTree?.grouped && !candidate.modelReviewDirectory &&
        candidate.subdir !== UNCLASSIFIED_GROUP && needsCategoryReview(file, candidate)
        ? { ...candidate, subdir: UNCLASSIFIED_GROUP, topic: null, confidenceTier: 'low', reason: '用途线索不足，需复核' }
        : candidate
      const scopeRoot = pickScopeRoot(file.absPath, scopeRoots)
      const leaf = canonicalLeaf(classification.subdir)
      const placementKey = foldFilesystemPath(resolveTargetPath(scopeRoot, classification))
      const specificTopic = isConcreteTopic(classification.topic) && !LEAF_TOPICS.has(leaf) ? classification.topic : undefined
      const placement = classification.modelReviewDirectory || specificTopic ? undefined : categoryTree?.placements.get(placementKey)
      const broadLeaf = placement?.broadLeaf || isBroadCategoryLeaf(canonicalLeaf(candidate.subdir))
      let finalDir = classification.modelReviewDirectory ?? placement?.targetDir ?? join(scopeRoot, broadLeaf ? UNCLASSIFIED_GROUP : leaf)
      let topic = placement?.topic ??
        (broadLeaf && !classification.modelReviewDirectory ? UNCLASSIFIED_GROUP : canonicalLeaf(classification.topic))
      const finalLeaf = specificTopic ? leaf : placement ? placement.leaf
        : classification.modelReviewDirectory
          ? (topic && foldFilesystemPath(finalDir) === foldFilesystemPath(join(scopeRoot, topic)) ? null : basename(finalDir))
          : broadLeaf ? null : leaf
      const evidenceLeaf = finalLeaf === null ? UNCLASSIFIED_GROUP : canonicalLeaf(finalLeaf)
      const snapshot = parsed?.evidenceText ?? parsed?.snippet ?? ''
      const spreadsheet = /\.(?:xlsx?|csv)$/iu.test(file.absPath)
      const fromModel = Boolean(modelMap?.has(file.absPath))
      const named = analyzeRuleMatches(file)
      const titleLeaf = canonicalLeaf(named.classification.subdir)
      const clue = named.classification.keywords[0]
      const titleMatch = named.matchedSubdirs.length === 1 && titleLeaf !== UNCLASSIFIED_GROUP && clue &&
        (clue !== 'ppt' || /ppt/iu.test(parse(file.absPath).name)) ? { leaf: titleLeaf, clue } : undefined
      const evidenceInput = { leaf: evidenceLeaf, snapshot, fileType: file.fileType, spreadsheet, titleMatch,
        fromModel,
        modelPurposeText: fromModel && file.fileType === 'document' && evidenceLeaf === leaf &&
          leaf !== UNCLASSIFIED_GROUP && leaf !== OTHER_TOPIC && !broadLeaf && (!classification.modelReviewDirectory || (specificTopic && !isConcreteTopic(leaf))) &&
          !needsCategoryReview(file, classification)
          ? classification.snippet.slice(0, 800) : undefined,
        modelQuote: classification.modelQuote?.leaf === evidenceLeaf
          ? snapshot.slice(classification.modelQuote.start, classification.modelQuote.start + classification.modelQuote.length)
          : undefined,
        modelReason: classification.modelReason, trigger: classification.modelTrigger }
      const original = titleLeaf !== evidenceLeaf && titleLeaf !== UNCLASSIFIED_GROUP
        ? assessBodyConfidence({ ...evidenceInput, leaf: titleLeaf, modelQuote: undefined, modelPurposeText: undefined }) : null
      const finalAssessment = assessBodyConfidence(evidenceInput)
      const assessment = original?.evidence.code === 'conflict' ? original : finalAssessment
      let finalTier = assessment.tier
      let reason = assessment.evidence.code === 'referenceOnly' ? assessment.evidence.ruleReason
        : broadLeaf ? `${classification.reason}；用途名过于宽泛，需复核` : classification.reason
      if (assessment.evidence.code === 'conflict' && !reason.includes('冲突')) {
        const candidateLabel = original?.evidence.code === 'conflict'
          ? `文件名指向「${titleLeaf}」` : `建议小类为「${evidenceLeaf}」`
        reason = `${candidateLabel}；${assessment.evidence.ruleReason}；${reason}`
      }
      let unplaced = !classification.modelReviewDirectory && !placement && Boolean(categoryTree?.unplaced.has(placementKey))
      if (placement) {
        reason = categoryPlacementReason(reason, placement)
      } else if (unplaced) {
        finalTier = 'low'
        reason = `${reason}；两级目录未通过路径校验，待用户指定目标`
      }
      if (parsed && !parsed.snippet.trim() && file.fileType === 'document') {
        reason += '；正文不可用，无法核对文件名，需复核'
      }
      const modelFailure = modelFailures?.get(file.absPath)
      if (modelFailure) reason = `${modelFailure}，已回退规则；${reason}`
      if (parsed?.note && !reason.includes(parsed.note)) reason = `${reason}；${parsed.note}`
      // 证据核验使用具体用途。自动目录只接受白名单组合，不能用历史、缓存或自由文本扩展目录。
      const owner = LEAF_TOPICS.get(evidenceLeaf)
      if (!unplaced && evidenceLeaf !== UNCLASSIFIED_GROUP) {
        if (!placement && !classification.modelReviewDirectory) {
          topic = owner ?? OTHER_TOPIC
          finalDir = owner ? join(scopeRoot, owner, evidenceLeaf) : join(scopeRoot, OTHER_TOPIC)
        }
        if (!owner || topic !== owner || basename(finalDir) !== evidenceLeaf) {
          reason += '；具体用途「' + evidenceLeaf + '」归入「' +
            (isConcreteTopic(topic) ? topic + ' › ' : '') + OTHER_TOPIC + '」'
          if (finalTier === 'high') finalTier = 'medium'
        }
      }
      if (finalTier === 'low') {
        if (fromModel && !unplaced && !broadLeaf && evidenceLeaf !== UNCLASSIFIED_GROUP &&
            assessment.evidence.code !== 'referenceOnly') {
          assessment.evidence.suggestedDirectory = finalDir
        }
        finalDir = join(scopeRoot, UNCLASSIFIED_GROUP)
        topic = UNCLASSIFIED_GROUP
      }
      let excluded = false
      try {
        assertWritableTarget(finalDir, scopeRoots, task.exclusions, this.policy)
      } catch (error) {
        if (!isDomainError(error)) throw error
        unplaced = true
        finalDir = join(scopeRoot, UNCLASSIFIED_GROUP)
        finalTier = 'low'
        topic = null
        delete assessment.evidence.suggestedDirectory
        try {
          assertWritableTarget(finalDir, scopeRoots, task.exclusions, this.policy)
        } catch (fallbackError) {
          if (!isDomainError(fallbackError)) throw fallbackError
          excluded = true
        }
        reason += '；目标目录校验失败（' + error.code + '）' +
          (excluded ? '，未归类目录也不可用，已排除并保留原位' : '，已降级为未归类')
      }

      // 落库的是**完整目标文件路径**（目录 + 原文件名），执行阶段直接作为 toPath。
      if (unplaced) {
        assessment.evidence.code = 'targetInvalid'
        assessment.evidence.ruleReason += '；目标目录未通过校验'
      }
      if (evidenceLeaf !== leaf && evidenceLeaf !== UNCLASSIFIED_GROUP) {
        assessment.evidence.ruleReason += `；按最终小类「${evidenceLeaf}」核验`
      }
      writeProposal(fileId, {
        targetPath: excluded ? file.absPath : join(finalDir, basename(file.absPath)),
        keywords: classification.keywords, confidenceEvidence: assessment.evidence,
        snippet: parsed?.snippet ?? classification.snippet, confidenceTier: finalTier, status: excluded ? 'excluded' : 'pending', reason, topic,
      }, evidence?.forPlacement({ candidate, leaf: evidenceLeaf, fromModel, broad: broadLeaf, unplaced, placement }))
    }

    return batch.length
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
    if (options.executionReady === true) clauses.push(EXECUTION_READY)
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
        `SELECT p.*, p.id IN (SELECT proposal_id FROM execution_items WHERE task_id = ?) AS attempted, f.abs_path AS abs_path, f.size AS size, f.mtime_ms AS mtime_ms,
                f.content_hash, f.file_type AS file_type,
                substr(f.abs_path, length(f.abs_path) - length(f.rel_path) + 1) AS file_name
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY CASE p.confidence_tier WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
                  f.abs_path, p.id
         LIMIT ? OFFSET ?`,
      )
      .all(taskId, ...(params as never[]), limit, offset) as unknown as ProposalRow[]

    const nextOffset = offset + rows.length
    const nextCursor =
      rows.length === limit ? Buffer.from(String(nextOffset), 'utf8').toString('base64') : null

    return {
      items: rows.map(mapProposalRow),
      counts: this.countProposals(taskId),
      ...(!options.cursor && !options.executionReady ? { executionReadyCount: executionReadyCount(this.db, taskId) } : {}),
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
           AND p.id NOT IN (SELECT proposal_id FROM execution_items WHERE task_id = ?)
         ORDER BY f.abs_path`,
      )
      .all(taskId, taskId) as unknown as ConflictProposalRow[]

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
       (id, task_id, proposal_id, target_path, original_target_path, existing_size, existing_mtime_ms, strategy, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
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
          row.target_path,
          existing?.size ?? null,
          existing === null ? null : Math.round(existing.mtimeMs),
          createdAt,
        )
        linkConflict.run(conflictId, row.proposal_id)
        createdIds.push(conflictId)
      }
    })

    // BR-20：启用自动改名后也处理旧的未决冲突。
    if ((createdIds.length > 0 || unresolved.size > 0) && this.getSettings().conflictPolicy === 'rename') {
      const queued = this.db.prepare('SELECT id FROM conflicts WHERE task_id = ? AND resolved = 0 ORDER BY created_at, rowid')
        .all(taskId) as Array<{ id: string }>
      for (const { id } of queued) {
        await this.autoResolveKeepBoth(taskId, id)
      }
    }

    return { created: createdIds.length, unresolved: this.countUnresolvedConflicts(taskId) }
  }

  async enableAutoRenameConflicts(): Promise<{ tasks: number; renamed: number; remaining: number }> {
    this.patchSettings({ conflictPolicy: 'rename', renameTemplate: '{name}_{n}{ext}' })
    return renameExistingConflicts(this.db, (id) => this.detectConflicts(id))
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
      await this.assertDestinationDirectory(task, scopes, dirname(row.target_path))
      const newTarget = await this.uniqueTargetPath(taskId, row.target_path)
      assertWritableTarget(newTarget, scopes, task.exclusions, this.policy)
      withTransaction(this.db, () => {
        const current = this.findConflict(taskId, conflictId)
        if (!current || current.resolved || current.target_path !== row.target_path ||
          hasTargetReservation(this.db, taskId, row.proposal_id, newTarget)) return
        this.db
          .prepare("UPDATE conflicts SET resolved = 1, strategy = 'keepBoth', target_path = ? WHERE id = ?")
          .run(newTarget, conflictId)
        this.setProposalTarget(row.proposal_id, newTarget)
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
   * 目标文件已消失且同批没有其他建议占用目标时，建议回到 pending（DC-06、DC-07）。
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
    const peer = input.stayPeerId
    if (peer !== undefined || input.moveIncoming !== undefined) {
      if (strategy !== 'skipFile' || typeof peer !== 'string' || peer === row.proposal_id ||
          (input.moveIncoming !== undefined && typeof input.moveIncoming !== 'boolean')) {
        throw new DomainError('E_INVALID_ARGUMENT', '请选择有效的同名文件')
      }
      const roots = task.rangeRoots.map(scope => scope.path).sort((a,b) => b.length - a.length)
      const source = (path: string) => roots.find(root => isWithin(path, root))
      const other = this.db.prepare(`SELECT p.target_path, f.abs_path FROM proposals p JOIN files f ON f.id=p.file_id
        WHERE p.task_id=? AND p.id=? AND p.status IN ('pending','confirmed') AND ${UNATTEMPTED}`)
        .get(taskId, peer) as {target_path:string; abs_path:string} | undefined
      if (existing || row.existing_size !== null || !other || foldPath(other.target_path) !== foldPath(row.target_path) ||
          !source(row.abs_path) || source(other.abs_path) !== source(row.abs_path) ||
          this.findConflictOrThrow(taskId, conflictId).resolved || this.requireTask(taskId).status !== 'ready') {
        throw new DomainError('E_TASK_STATE_INVALID', '同名文件状态已变化，请刷新后重新选择')
      }
    }
    if (existing === null && !hasTargetReservation(this.db, taskId, row.proposal_id, row.target_path)) {
      withTransaction(this.db, () => {
        this.db.prepare('UPDATE conflicts SET resolved = 1 WHERE id = ?').run(conflictId)
        this.setProposalState(row.proposal_id, 'pending')
      })
      return mapConflictRow(this.findConflictOrThrow(taskId, conflictId))
    }

    if (strategy === 'skipFile') {
      withTransaction(this.db, () => {
        if (peer !== undefined) this.applyOperation(task, [], {op:'exclude', proposalIds:[peer]}, peer)
        this.db.prepare("UPDATE conflicts SET resolved = 1, strategy = 'skipFile' WHERE id = ?").run(conflictId)
        this.setProposalState(row.proposal_id, input.moveIncoming ? 'pending' : 'excluded')
      })
      this.finishIfSettled(task)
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
      this.setProposalTarget(row.proposal_id, newTarget)
    })
    return mapConflictRow(this.findConflictOrThrow(taskId, conflictId))
  }

  /**
   * FR-08 / BR-02 / DC-06：三份及以上同名文件按组一次性处理。
   *
   * entries 列出的建议分别去往 keep / rename / stay；未列出的同名建议保持不变
   * （例如位于其他来源目录、不在本次处理清单里的文件）。应用后同一 targetPath
   * 仍至多保留一条 pending / confirmed 建议，否则整体回滚。只写建议层（BR-01）。
   */
  async resolveConflictGroup(taskId: string, input: ResolveConflictGroupInput): Promise<ResolveConflictGroupResult> {
    const task = this.requireTask(taskId)
    if (task.status !== 'ready') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许处理冲突`, {
        status: task.status,
      })
    }
    if (!input || typeof input.targetPath !== 'string' || input.targetPath.trim() === '' ||
        !Array.isArray(input.entries) || input.entries.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '请提交同名组的处理清单', {})
    }
    const targetKey = foldPath(input.targetPath)
    const queryGroup = () => this.db.prepare(
      `SELECT p.id AS proposal_id, p.status AS status, p.target_path AS target_path,
              f.abs_path AS abs_path, ${ATTEMPTED} AS move_recorded
       FROM proposals p JOIN files f ON f.id = p.file_id
       WHERE p.task_id = ? AND p.status IN ('pending', 'confirmed', 'conflict')`,
    ).all(taskId) as unknown as ConflictGroupProposalRow[]
    const groupRows = queryGroup().filter((row) =>
      row.move_recorded === 0 && foldPath(row.target_path) === targetKey)
    if (groupRows.length === 0) {
      throw new DomainError('E_TASK_STATE_INVALID', '同名组已不存在，请刷新后重试', {
        targetPath: input.targetPath,
      })
    }
    const targetPath = groupRows[0]!.target_path
    const byId = new Map(groupRows.map((row) => [row.proposal_id, row]))
    const seen = new Set<string>()
    const keeps: string[] = []
    for (const entry of input.entries) {
      if (!entry || typeof entry.proposalId !== 'string' || !['keep', 'rename', 'stay'].includes(entry.action)) {
        throw new DomainError('E_INVALID_ARGUMENT', '同名组处理项无效', { entry })
      }
      if (seen.has(entry.proposalId) || !byId.has(entry.proposalId)) {
        throw new DomainError('E_TASK_STATE_INVALID', '同名组清单已变化，请刷新后重试', {
          proposalId: entry.proposalId,
        })
      }
      seen.add(entry.proposalId)
      if (entry.action === 'keep') keeps.push(entry.proposalId)
    }
    if (keeps.length > 1) {
      throw new DomainError('E_INVALID_ARGUMENT', '同一目标目录只能有一份文件保留原名', {
        keepProposalIds: keeps,
      })
    }
    const existing = await this.ops.statFile(targetPath)
    if (keeps.length > 0 && existing !== null) {
      throw new DomainError('E_NAME_CONFLICT', '目标位置已有同名文件，不能保留原名', {
        targetPath,
      })
    }

    const scopes = task.rangeRoots.map((scope) => scope.path)
    const reserved = new Set<string>()
    const renamed = new Map<string, string>()
    const renameRows = input.entries
      .filter((entry) => entry.action === 'rename')
      .map((entry) => byId.get(entry.proposalId)!)
      .sort((a, b) => a.abs_path.localeCompare(b.abs_path))
    for (const row of renameRows) {
      assertWritableTarget(dirname(targetPath), scopes, task.exclusions, this.policy)
      renamed.set(row.proposal_id, await this.uniqueTargetPath(taskId, targetPath, reserved))
    }

    const entries = input.entries as Array<{ proposalId: string; action: ConflictGroupAction }>
    const affectedIds = new Set(seen)
    withTransaction(this.db, () => {
      const current = queryGroup().filter((row) =>
        row.move_recorded === 0 && foldPath(row.target_path) === targetKey)
      const currentIds = new Set(current.map((row) => row.proposal_id))
      if (currentIds.size !== affectedIds.size || [...affectedIds].some((id) => !currentIds.has(id)) ||
          this.requireTask(taskId).status !== 'ready') {
        throw new DomainError('E_TASK_STATE_INVALID', '同名组清单已变化，请刷新后重试', { targetPath })
      }
      const currentById = new Map(current.map((row) => [row.proposal_id, row]))
      const conflictOf = this.db.prepare(
        'SELECT id FROM conflicts WHERE task_id = ? AND proposal_id = ? AND resolved = 0',
      )
      const resolve = this.db.prepare("UPDATE conflicts SET resolved = 1, strategy = 'skipFile' WHERE id = ?")
      const resolveRenamed = this.db.prepare(
        "UPDATE conflicts SET resolved = 1, strategy = 'keepBoth', target_path = ? WHERE id = ?",
      )
      const resolveKept = this.db.prepare('UPDATE conflicts SET resolved = 1 WHERE id = ?')
      for (const entry of entries) {
        const conflict = conflictOf.get(taskId, entry.proposalId) as { id: string } | undefined
        if (entry.action === 'stay') {
          if (conflict) resolve.run(conflict.id)
          this.setProposalState(entry.proposalId, 'excluded')
        } else if (entry.action === 'rename') {
          const next = renamed.get(entry.proposalId)!
          if (conflict) resolveRenamed.run(next, conflict.id)
          this.setProposalTarget(entry.proposalId, next)
        } else {
          if (conflict) resolveKept.run(conflict.id)
          const status = currentById.get(entry.proposalId)!.status
          this.setProposalState(entry.proposalId, status === 'conflict' ? 'pending' : status)
        }
      }
      const remaining = queryGroup().filter((row) =>
        row.move_recorded === 0 && foldPath(row.target_path) === targetKey)
      if (remaining.length > 1) {
        throw new DomainError('E_TASK_STATE_INVALID', '同一目标目录仍有其他同名文件，请刷新后重试', {
          targetPath,
          proposalIds: remaining.map((row) => row.proposal_id),
        })
      }
      this.finishIfSettled(task)
    })

    const conflicts = this.db
      .prepare(`${CONFLICT_SELECT} WHERE c.task_id = ? ORDER BY c.resolved, c.created_at, f.abs_path`)
      .all(taskId) as unknown as ConflictJoinRow[]
    return { items: conflicts.filter((row) => affectedIds.has(row.proposal_id)).map(mapConflictRow) }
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

  /** 建议层状态切换：同时解除冲突关联，供单个冲突与同名组共用。 */
  private setProposalState(proposalId: string, status: ProposalStatus): void {
    this.db.prepare('UPDATE proposals SET status = ?, conflict_id = NULL WHERE id = ?').run(status, proposalId)
  }

  /** 改名后回到待确认，供单个冲突与同名组共用。 */
  private setProposalTarget(proposalId: string, targetPath: string): void {
    this.db.prepare("UPDATE proposals SET target_path = ?, status = 'pending', conflict_id = NULL WHERE id = ?")
      .run(targetPath, proposalId)
  }

  /** BR-21：按设置里的命名模板生成不冲突路径（占位符 {name}/{n}/{ext}）。 */
  private async uniqueTargetPath(taskId: string, targetPath: string, reserved?: Set<string>): Promise<string> {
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
      if (used.has(foldPath(candidate)) || reserved?.has(foldPath(candidate))) continue
      if ((await this.ops.statFile(candidate)) !== null) continue
      reserved?.add(foldPath(candidate))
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
      if (applied) this.finishIfSettled(task)
    })
    return { applied, rejected, counts: this.countProposals(taskId) }
  }

  // 分目录执行后，最后几项也可能由用户排除或跳过。
  private finishIfSettled(task: Task): void {
    if (!task.stats.executed && !task.stats.failed) return
    const status = executionTaskStatus(this.db, task.id)
    if (status === 'completed' && !hasUnrevertedMoves(this.db, task.id)) this.taskState.completeRevert(task.id)
    else if (status !== 'ready') this.taskState.completeExecution(task.id, status, task.stats, new Date().toISOString())
  }

  private applyOperation(
    task: Task,
    scopes: readonly string[],
    operation: ProposalOperation,
    proposalId: string,
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT p.status, p.target_path, p.action, p.topic, p.reason, f.abs_path, ${ATTEMPTED} AS move_recorded
         FROM proposals p JOIN files f ON f.id = p.file_id
         WHERE p.id = ? AND p.task_id = ?`,
      )
      .get(proposalId, task.id) as (ProposalDestinationRow & { move_recorded: number }) | undefined
    if (!row) {
      throw new DomainError('E_INVALID_ARGUMENT', '建议不存在或不属于该任务', { proposalId })
    }
    if (row.move_recorded) throw new DomainError('E_TASK_STATE_INVALID', '已有移动结果的建议不能编辑，请在记录中核对')

    switch (operation.op) {
      case 'renameFile':
      case 'setTarget': {
        const { directory, target, topic, reason, renamed } = editProposalDestination(row, operation)
        assertWritableTarget(directory, scopes, task.exclusions, this.policy)
        if (renamed) assertWritableTarget(target, scopes, task.exclusions, this.policy)
        if (foldPath(target) === foldPath(row.target_path)) return false
        this.db
          .prepare(`UPDATE proposals SET target_path = ?, topic = ?, reason = ?, conflict_id = NULL,
                    action = CASE WHEN ? THEN 'rename' ELSE action END,
                    status = CASE WHEN status IN ('conflict', 'confirmed') THEN 'pending' ELSE status END WHERE id = ?`)
          .run(target, topic, reason, Number(renamed), proposalId)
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
      case 'restore':
      case 'unconfirm': {
        if (operation.op === 'restore') {
          if (row.status !== 'excluded' || foldPath(row.abs_path) === foldPath(row.target_path)) {
            throw new DomainError('E_TASK_STATE_INVALID', '该文件没有可恢复的排除建议')
          }
          assertWritableTarget(dirname(row.target_path), scopes, task.exclusions, this.policy)
          assertWritableTarget(row.target_path, scopes, task.exclusions, this.policy)
        } else if (row.status !== 'confirmed') {
          throw new DomainError('E_TASK_STATE_INVALID', '只能取消已确认的建议')
        }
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
    this.assertAvailable()
    if (this.indexing) throw new DomainError('E_TASK_BUSY', '正在建立索引，请稍后执行')
    const task = this.requireTask(taskId)
    if (task.status === 'executing') {
      throw new DomainError('E_TASK_BUSY', '该任务正在执行中', { taskId })
    }
    if (task.status !== 'ready') {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许执行`, { status: task.status })
    }

    // BR-02：存在未决冲突时显式阻断，避免用户以为整批都执行了（冲突项不会被静默跳过）。
    const categories = options.scope === 'categories'
    const bySource = options.scope === 'sources' || categories
    if (options.sourceRoots !== undefined && !bySource) throw new DomainError('E_INVALID_ARGUMENT', '请指定来源目录执行范围')
    const unresolvedConflicts = bySource ? 0 : this.countUnresolvedConflicts(taskId)
    if (unresolvedConflicts > 0) {
      throw new DomainError('E_NAME_CONFLICT', '仍有未处理的文件名冲突，请先处理冲突', {
        count: unresolvedConflicts,
      })
    }

    if (this.activeReverts.has(taskId)) throw new DomainError('E_TASK_BUSY', '该任务正在撤销')
    const roots = task.rangeRoots.map(({ path }) => path).sort((a, b) => b.length - a.length)
    const requested = options.sourceRoots
    if (bySource && (!Array.isArray(requested) || !requested.length || new Set(requested).size !== requested.length ||
        requested.some((root) => !roots.includes(root)))) {
      throw new DomainError('E_INVALID_ARGUMENT', '来源必须是本任务授权的目录')
    }
    const selectedRoots = new Set(requested)
    let checked: ExecutionRow[] | undefined
    let selection = options.selection
    if (bySource) {
      // 先核对清单的 ID、确认状态和目标快照，再按实际目标目录检查未入选的同组文件。
      let directories: Set<string> | undefined
      if (categories) {
        if (requested?.length !== 1 || !Array.isArray(selection)) {
          throw new DomainError('E_INVALID_ARGUMENT', '按分类执行需要指定一个来源及已确认文件清单')
        }
        checked = selectExecutionRows(this.db, taskId, selection)
        directories = new Set(selection.map(item => foldFilesystemPath(dirname(item.targetPath))))
      }
      const candidates = this.db.prepare(`SELECT p.id, p.target_path, p.status, f.abs_path
        FROM proposals p JOIN files f ON f.id = p.file_id
        WHERE p.task_id = ? AND p.status IN ('pending','confirmed','conflict') AND ${UNATTEMPTED}
        ORDER BY f.abs_path`).all(taskId) as Array<{ id: string; target_path: string; status: string; abs_path: string }>
      const eligible = new Map<string, string>()
      for (const row of candidates) {
        const root = roots.find(path => isWithin(row.abs_path, path))
        if (!root || !selectedRoots.has(root)) continue
        if (directories && !directories.has(foldFilesystemPath(dirname(row.target_path)))) continue
        if (row.status === 'conflict') throw new DomainError('E_NAME_CONFLICT', '所选目录仍有未处理的冲突')
        if (categories && row.status === 'pending') continue
        if (row.status !== 'confirmed') throw new DomainError('E_TASK_STATE_INVALID', '请先确认或排除所选目录的全部文件')
        eligible.set(row.id, row.target_path)
      }
      if (selection === undefined) {
        selection = [...eligible].map(([proposalId,targetPath]) => ({ proposalId, targetPath }))
      } else if (!Array.isArray(selection) || selection.some(item => !eligible.has(item?.proposalId))) {
        throw new DomainError('E_INVALID_ARGUMENT', '执行清单包含所选来源之外的文件')
      }
    }
    const rows = checked ?? selectExecutionRows(this.db, taskId, selection)
    if (rows.length === 0) throw new DomainError('E_INVALID_ARGUMENT', '没有尚未执行的已确认建议')
    this.taskState.claimExecution(taskId, ['ready'])
    return this.runExecutionRows(task, rows)
  }

  /** FR-10：失败项重试单独建批，已成功或待人工核对的文件不自动重试。 */
  async retryExecution(taskId: string, executionId: string): Promise<ExecutionReportDto> {
    this.assertAvailable()
    if (this.indexing) throw new DomainError('E_TASK_BUSY', '正在建立索引，请稍后重试')
    const task = this.requireTask(taskId)
    if (task.status === 'executing' || this.activeReverts.has(taskId)) {
      throw new DomainError('E_TASK_BUSY', '该任务正在执行或撤销', { taskId })
    }
    const allowed = ['ready', 'partially_failed', 'completed'] as const
    if (!allowed.some((status) => status === task.status)) {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许重试`, { status: task.status })
    }
    const rows = selectRetryRows(this.db, taskId, executionId)
    if (rows.length === 0) throw new DomainError('E_INVALID_ARGUMENT', '该批次没有可重试的失败项')
    this.taskState.claimExecution(taskId, allowed)
    return this.runExecutionRows(task, rows)
  }

  private async runExecutionRows(task: Task, rows: ExecutionRow[]): Promise<ExecutionReportDto> {
    this.activeExecutions++
    try {
      return await this.performExecutionRows(task, rows)
    } finally {
      this.activeExecutions--
    }
  }

  private async performExecutionRows(task: Task, rows: ExecutionRow[]): Promise<ExecutionReportDto> {
    const taskId = task.id
    const executionId = randomUUID()
    const scopes = task.rangeRoots.map((scope) => scope.path)
    const transaction = new MoveTransaction(this.db, this.ops, this.journal, {
      beforeApply: ({ toPath }) => this.assertDestinationDirectory(task, scopes, dirname(toPath)),
    })
    const items: ExecutionItemDto[] = []
    for (const row of rows) {
      const outcome = await transaction.run({
        taskId, proposalId: row.proposal_id, fromPath: row.from_path, toPath: row.target_path, executionId,
        expectedSource: { size: row.size, mtimeMs: row.mtime_ms, contentHash: row.content_hash },
      })
      items.push({
        id: outcome.executionItemId, proposalId: row.proposal_id, fromPath: row.from_path, toPath: row.target_path,
        result: outcome.result, errorCode: outcome.errorCode, message: outcome.message,
      })
    }
    const success = items.filter((item) => item.result === 'success').length
    const failed = items.length - success
    const stats = { ...task.stats, executed: task.stats.executed + success, failed: task.stats.failed + failed }
    const status = executionTaskStatus(this.db, taskId)
    this.taskState.completeExecution(taskId, status, stats, status === 'ready' ? null : new Date().toISOString())
    return { executionId, taskId, status: failed ? 'partially_failed' : 'completed', counts: { success, failed }, items }
  }

  /** 启动恢复：按 ADR-002 §5 判定未决事务，结果写回日志。 */
  async recover(): Promise<RecoveryResult> {
    this.assertMaintenanceIdle()
    this.maintenance = true
    try {
      this.recoveryReport = await new RecoveryService(this.ops, this.journal).run()
      reconcileRecoveredExecutions(this.db)
      return this.recoveryReport
    } finally {
      this.maintenance = false
    }
  }

  private assertAvailable(): void {
    if (this.maintenance) throw new DomainError('E_TASK_BUSY', '正在维护应用数据')
  }

  private assertMaintenanceIdle(): void {
    this.assertAvailable()
    if (this.indexing || this.activeReverts.size || this.activeExecutions ||
      [...this.scans.values()].some(({ status }) => ['running', 'paused', 'cancelling'].includes(status))) {
      throw new DomainError('E_TASK_BUSY', '有任务或索引正在处理，请稍后重试')
    }
  }

  listRecoveryReviews() {
    this.assertMaintenanceIdle()
    return { items: listRecoveryReviews(this.db, this.recoveryReport) }
  }

  async confirmRecoveryReview(input: RecoveryReviewInput) {
    this.assertMaintenanceIdle()
    this.maintenance = true
    try {
      const result = await resolveRecoveryReview(this.db, this.ops, this.journal, this.policy, input)
      if (this.recoveryReport) {
        this.recoveryReport.anomalies = this.recoveryReport.anomalies.filter((item) => item.executionItemId !== input.executionItemId)
      }
      this.dataRevision++
      return result
    } finally {
      this.maintenance = false
    }
  }

  async clearApplicationData(confirm: boolean, clearLogs: () => Promise<{ cleared: string[]; failed: string[] }>) {
    if (confirm !== true) throw new DomainError('E_INVALID_ARGUMENT', '必须明确确认清除应用数据')
    this.assertMaintenanceIdle()
    this.maintenance = true
    try {
      const result = clearStoredApplicationData(this.db)
      this.scans.clear()
      this.recoveryReport = undefined
      this.dataRevision++
      const logs = await clearLogs().catch(() => ({ cleared: [], failed: ['应用日志'] }))
      return { ...result, logs }
    } finally {
      this.maintenance = false
    }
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
   * D-02：超出撤销窗口直接拒绝；只重试尚未成功撤销的项。
   */
  async revert(taskId: string, options: RevertOptions): Promise<RevertReportDto> {
    this.assertAvailable()
    if (this.indexing) throw new DomainError('E_TASK_BUSY', '正在建立索引，请稍后撤销')
    const task = this.requireTask(taskId)
    if (this.activeReverts.has(taskId)) {
      throw new DomainError('E_TASK_BUSY', '该任务正在撤销', { taskId })
    }
    if (!['ready', 'completed', 'partially_failed', 'reverted'].includes(task.status)) {
      throw new DomainError('E_TASK_STATE_INVALID', `任务状态 ${task.status} 不允许撤销`, { status: task.status })
    }

    const rows = this.db
      .prepare(
        `SELECT e.id, e.proposal_id, e.from_path, e.to_path, e.finished_at,
           EXISTS (SELECT 1 FROM revert_items i WHERE i.execution_item_id = e.id AND i.result = 'reverted') AS already_reverted
         FROM execution_items e
         WHERE e.task_id = ? AND e.execution_id = ? AND e.result = 'success'
           AND NOT EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id)
            AND COALESCE((SELECT j.state FROM journal j WHERE j.execution_item_id = e.id ORDER BY j.seq DESC LIMIT 1), '') <> 'unknown'
         ORDER BY e.finished_at`,
      )
      .all(taskId, options.executionId) as unknown as Array<RevertExecutionRow & { finished_at: string | null; already_reverted: number }>

    if (rows.length === 0) {
      throw new DomainError('E_INVALID_ARGUMENT', '该批次没有可撤销的成功项', { executionId: options.executionId })
    }

    const pending = rows.filter((row) => !row.already_reverted)
    if (pending.length === 0) {
      throw new DomainError('E_TASK_STATE_INVALID', '该批次的可恢复项已全部撤销', { executionId: options.executionId })
    }

    // D-02：重试仍以原批次最早的成功项计算窗口。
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
    this.db
      .prepare(
        'INSERT INTO revert_runs (id, task_id, execution_id, mode, result, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(revertId, taskId, options.executionId, mode, 'running', new Date().toISOString(), null)

    const transaction = new MoveTransaction(this.db, this.ops, this.journal)
    const items: RevertItemDto[] = []
    const insertItem = this.db.prepare(
      'INSERT INTO revert_items (id, revert_run_id, execution_item_id, result, reason, code) VALUES (?, ?, ?, ?, ?, ?)',
    )
    this.activeReverts.add(taskId)
    try {
      const revertedDirs = new Set<string>()
      for (const row of pending) {
        const item = await revertExecutionItem(this.db, this.ops, transaction, row, taskId, revertId, mode)
        insertItem.run(randomUUID(), revertId, item.executionItemId, item.result, item.reason, item.code)
        items.push(item)
        if (item.result === 'reverted') revertedDirs.add(dirname(row.to_path))
      }
      for (const row of rows) if (row.already_reverted) revertedDirs.add(dirname(row.to_path))
      const scopes = task.rangeRoots.map((scope) => scope.path)
      for (const dir of revertedDirs) {
        try {
          await this.ops.pruneEmptyDirs(dir, scopes)
        } catch (error) {
          console.warn(`[revert] 清理空分类目录失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const revertedCount = items.filter((item) => item.result === 'reverted').length
      const result = revertedCount === items.length ? 'completed' : revertedCount > 0 ? 'partially_completed' : 'failed'
      withTransaction(this.db, () => {
        this.db.prepare('UPDATE revert_runs SET result = ?, finished_at = ? WHERE id = ?')
          .run(result, new Date().toISOString(), revertId)
        if (revertedCount > 0 && !hasUnrevertedMoves(this.db, taskId)) {
          const status = executionTaskStatus(this.db, taskId)
          if (status === 'completed') this.taskState.completeRevert(taskId)
        }
      })
      return { revertId, taskId, result, items }
    } finally {
      this.activeReverts.delete(taskId)
    }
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
   * 判定口径见 classify.ts；只有编号等通用线索且正文为空的文档留待复核。
   */
  private ambiguousFiles(
    files: readonly ScannedFile[],
    snippets?: Map<string, SnippetResult>,
  ): Array<{ file: ScannedFile; analysis: RuleMatchAnalysis }> {
    const result: Array<{ file: ScannedFile; analysis: RuleMatchAnalysis }> = []
    for (const file of files) {
      const parsed = snippets?.get(file.absPath)
      if (parsed?.referenceOnly) continue
      if (lacksDocumentEvidence(file, parsed?.snippet ?? '') || file.size === 0 ||
          (parsed?.note === null && !parsed.snippet && isTextLike(file.absPath))) continue
      const analysis = analyzeRuleMatches(file, parsed?.purposeSnippet ?? parsed?.snippet ?? '', parsed?.note ?? null)
      if (!analysis.isAmbiguous) continue
      const snapshot = parsed?.evidenceText ?? parsed?.snippet ?? ''
      if (uniqueBodyPurpose(snapshot, /\.(?:xlsx?|csv)$/iu.test(file.absPath))) continue
      const { evidence } = assessBodyConfidence({
        leaf: analysis.classification.subdir, snapshot, fileType: file.fileType,
      })
      if (evidence.code === 'template' || evidence.code === 'referenceOnly' || evidence.code === 'unreadable') continue
      result.push({ file, analysis })
    }
    return result
  }

  private classifyLocalBody(file: ScannedFile, parsed?: SnippetResult): Classification {
    if (parsed?.referenceOnly) return {
      subdir: UNCLASSIFIED_GROUP, topic: null, keywords: [], snippet: '', confidenceTier: 'low', reason: '文件清单或索引',
    }
    const snippet = parsed?.purposeSnippet ?? parsed?.snippet ?? ''
    const classification = this.adapter.classify(file, snippet, parsed?.note ?? null)
    // 只有文件名规则无法定出候选时才用正文独立定类；明确文件名不再被正文的弱线索覆盖。
    const subdir = classification.subdir === UNCLASSIFIED_GROUP
      ? uniqueBodyPurpose(parsed?.evidenceText ?? parsed?.snippet ?? '', /\.(?:xlsx?|csv)$/iu.test(file.absPath))
      : undefined
    return subdir ? { ...classification, subdir, topic: subdir, reason: '正文用途模式匹配' } : classification
  }

  /**
   * 缓存键 = 模型输入摘要（prompt 版本 + 模型身份 + 文件名/相对路径/类型/片段）。
   *
   * 不含绝对路径与密钥；不读文件、不算内容哈希（NFR-P-10）；改名或换模型会自然失效。
   */
  private modelCacheKey(config: ModelConfig, file: ScannedFile, snippet: string, snapshot: string): string {
    const material = JSON.stringify([
      CLASSIFY_PROMPT_VERSION,
      config.provider,
      config.baseUrl,
      config.model,
      basename(file.absPath),
      file.relPath,
      file.fileType,
      snippet.slice(0, 800),
      snapshot,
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
        modelReason: typeof parsed.modelReason === 'string' ? parsed.modelReason : null,
        modelQuote: parsed.modelQuote && parsed.modelQuote.leaf === parsed.subdir && Number.isSafeInteger(parsed.modelQuote.start) &&
          parsed.modelQuote.start >= 0 && Number.isSafeInteger(parsed.modelQuote.length) &&
          parsed.modelQuote.length >= 4 && parsed.modelQuote.length <= 120 ? parsed.modelQuote : undefined,
      }
    } catch {
      return null
    }
  }

  /** 缓存模型原始建议，复扫时重新核验理由和目标目录。 */
  private writeModelCache(cacheKey: string, classification: Classification): void {
    if (classification.modelTrigger) return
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
            modelReason: classification.modelReason,
            modelQuote: classification.modelQuote,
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

    // 同一范围内同名且正文证据一致的文件只推理一次，仍为每个来源单独生成建议。
    const scopes = task.rangeRoots.map((scope) => scope.path)
    const representatives = new Map<string, string>()
    const copies = new Map<string, string>()
    const ambiguous = this.ambiguousFiles(files, snippets).filter(({ file }) => {
      const parsed = snippets?.get(file.absPath)
      const snippet = (parsed?.purposeSnippet ?? parsed?.snippet)?.trim()
      if (!snippet) return true
      const key = JSON.stringify([pickScopeRoot(file.absPath, scopes), foldFilesystemPath(basename(file.absPath)), snippet,
        parsed?.evidenceText ?? parsed?.snippet])
      const first = representatives.get(key)
      if (first) copies.set(file.absPath, first)
      else representatives.set(key, file.absPath)
      return !first
    })
    const result = new Map<string, Classification>()
    onProgress?.(0, ambiguous.length)
    if (ambiguous.length === 0) return result

    const conflicts = new Map(ambiguous.flatMap(({ file, analysis }) =>
      analysis.contentReview ? [[file.absPath, analysis.contentReview] as const] : []))
    const directoryChecks = new Map<string, Promise<boolean>>()
    const checkDirectory = (target: string): Promise<boolean> => {
      const key = foldFilesystemPath(target)
      let check = directoryChecks.get(key)
      if (!check) {
        check = this.assertDestinationDirectory(task, scopes, target).then(() => true, () => false)
        directoryChecks.set(key, check)
      }
      return check
    }
    const accept = async (file: ScannedFile, classification: Classification): Promise<Classification | null> => {
      const category = normalizeCategoryName(classification.subdir)
      if (!category) return null
      const canonicalCategory = canonicalLeaf(category)
      const conflict = conflicts.get(file.absPath)
      const parsed = snippets?.get(file.absPath)
      const snapshot = parsed?.evidenceText ?? parsed?.snippet ?? ''
      if (conflict && canonicalCategory === canonicalLeaf(conflict.named)) {
        const body = assessBodyConfidence({ leaf: canonicalCategory, fileType: file.fileType,
          snapshot })
        if (body.tier === 'low') return null
      }
      const root = pickScopeRoot(file.absPath, scopes)
      const fileName = basename(file.absPath)
      const redirect = conflict || category === UNCLASSIFIED_GROUP ? undefined : correctModelTopic(fileName, category)
      const destination = redirect ?? (isConcreteTopic(classification.topic) && !LEAF_TOPICS.has(canonicalCategory)
        ? { topic: classification.topic, leaf: null } : undefined)
      const modelReviewDirectory = destination
        ? await chooseCategoryDirectory(root, destination.topic, destination.leaf, checkDirectory)
        : undefined
      if (destination && !modelReviewDirectory) return null
      const subdir = canonicalCategory
      const accepted: Classification = {
        ...classification,
        subdir,
        topic: redirect?.topic ?? LEAF_TOPICS.get(subdir) ?? (isConcreteTopic(classification.topic) ? classification.topic : subdir),
        keywords: verifiedCategoryKeywords('', classification.snippet, classification.keywords),
        modelReviewDirectory,
        reason: redirect ? `${classification.reason}；模型把小类填成了大类名，已按大类处理`
          : modelCategoryReason(classification.reason, false, category !== subdir),
      }
      if (conflict) accepted.reason = conflict.reason + '；' + accepted.reason
      result.set(file.absPath, accepted)
      return accepted
    }

    const pending: Array<{ file: ScannedFile; key: string; snippet: string }> = []
    for (const { file } of ambiguous) {
      await control?.checkpoint()
      const parsed = snippets?.get(file.absPath)
      const snippet = parsed?.purposeSnippet ?? parsed?.snippet ?? ''
      const key = this.modelCacheKey(config, file, snippet, parsed?.evidenceText ?? parsed?.snippet ?? '')
      const cached = this.readModelCache(key)
      if (cached !== null && await accept(file, { ...cached, snippet })) {
        continue
      }
      pending.push({ file, key, snippet })
    }
    onProgress?.(result.size, ambiguous.length)
    function includeCopies() {
      for (const [path, first] of copies) {
        const classification = result.get(first)
        if (classification) result.set(path, classification)
        const failure = failures.get(first)
        if (failure) failures.set(path, failure)
      }
      return result
    }
    if (pending.length === 0) return includeCopies()

    const supervisor = this.modelSupervisor({ baseUrl: config.baseUrl, model: config.model, apiKey })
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
            bodyOnly: conflicts.has(entry.file.absPath),
          })),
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
          if (accepted) {
            const parsed = snippets?.get(entry.file.absPath)
            const snapshot = parsed?.evidenceText ?? parsed?.snippet ?? ''
            const quote = suggestion.purposeQuote
            const start = quote && entry.snippet.slice(0, 800).includes(quote) ? snapshot.indexOf(quote) : -1
            if (quote && start >= 0) accepted.modelQuote = { leaf: accepted.subdir, start, length: quote.length }
            proposalEvidenceLog()?.modelReasons.set(accepted, suggestion.reason)
            this.writeModelCache(entry.key, { ...classification, subdir: accepted.subdir,
              modelQuote: accepted.modelQuote })
          } else failures.set(entry.file.absPath, conflicts.has(entry.file.absPath)
            ? '模型建议未通过正文或目录校验' : '本地模型建议的目录未通过校验')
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
    await runBatches(pending)

    this.pruneModelCache()
    return includeCopies()
  }

  /** FR-06：模型归纳主题和单级用途名称，目录层级由应用按范围构造。 */
  private async buildCategoryTree(
    task: Task,
    files: ScannedFile[],
    modelMap: Map<string, Classification>,
    snippets: Map<string, SnippetResult>,
    control: ScanControl,
  ): Promise<CategoryTree> {
    const config = this.storedModelConfig()
    const apiKey = this.modelEnabled(config) ? this.effectiveApiKey(config) : null
    const groupCategories = apiKey === null ? undefined : this.modelSupervisor({ baseUrl: config.baseUrl, model: config.model, apiKey }).groupCategories
    const tree: CategoryTree = { placements: new Map(), unplaced: new Set(), usedFallback: false, unmatchedLeaves: new Set(), grouped: this.modelEnabled(config) }
    const leafMemory: ConfirmedLeafCache = new Map()

    const scopes = task.rangeRoots.map((scope) => scope.path)
    const byCategory = new Map<string, CategorySummary & { roots: Map<string, number> }>()
    for (let index = 0; index < files.length; index += 1) {
      if (index % INSERT_BATCH === 0) {
        await yieldToMain()
        await control.checkpoint()
      }
      const file = files[index]!
      const parsed = snippets.get(file.absPath)
      const classification = modelMap.get(file.absPath) ?? this.classifyLocalBody(file, parsed)
      const { subdir } = classification
      if (classification.modelReviewDirectory || (isConcreteTopic(classification.topic) && !LEAF_TOPICS.has(subdir)) || subdir === UNCLASSIFIED_GROUP ||
          normalizeCategoryName(subdir) !== subdir || needsCategoryReview(file, classification)) continue
      const categoryKey = process.platform === 'win32' ? subdir.toLowerCase() : subdir
      const root = pickScopeRoot(file.absPath, scopes)
      const summary = byCategory.get(categoryKey) ?? { subdir, count: 0, roots: new Map<string, number>() }
      summary.count += 1
      summary.roots.set(root, (summary.roots.get(root) ?? 0) + 1)
      byCategory.set(categoryKey, summary)
    }

    const categories = [...byCategory.values()].sort((a, b) => b.count - a.count || a.subdir.localeCompare(b.subdir, 'zh-CN'))
    const topics = new Map<string, string>()
    const checkedDirs = new Map<string, Promise<boolean>>()
    const concreteByLeaf = new Map<string, Set<string>>()
    const deferred: Array<CategoryPlacementInput & { subdir: string; count: number; unmatched: boolean }> = []
    const checkDirectory = (target: string): Promise<boolean> => {
      const key = foldFilesystemPath(target)
      let check = checkedDirs.get(key)
      if (!check) {
        check = this.assertDestinationDirectory(task, scopes, target).then(() => true, () => false)
        checkedDirs.set(key, check)
      }
      return check
    }
    const recordPlacement = async (input: (typeof deferred)[number]): Promise<void> => {
      const { root, subdir, sourceLeaf, unmatched } = input
      const sourceKey = foldFilesystemPath(join(root, subdir))
      const leafKey = foldFilesystemPath(join(root, input.groupedLeaf ?? sourceLeaf))
      const placement = await placeCategory(input, {
        db: this.db, taskId: task.id, cache: leafMemory,
        batchTopics: concreteByLeaf.get(leafKey), checkDirectory,
      })
      if (!placement) {
        tree.unplaced.add(sourceKey)
        return
      }
      if (placement.fallback) tree.usedFallback = true
      if (unmatched && placement.topic === OTHER_TOPIC) tree.unmatchedLeaves.add(subdir)
      tree.placements.set(sourceKey, placement)
      if (!isConcreteTopic(placement.topic)) return
      topics.set(foldFilesystemPath(placement.topic), placement.topic)
      const parent = dirname(placement.targetDir)
      if (isConcreteTopic(input.topic) && foldFilesystemPath(parent) === foldFilesystemPath(join(root, placement.topic))) {
        const placedLeafKey = foldFilesystemPath(join(root, canonicalLeaf(basename(placement.targetDir))))
        const concrete = concreteByLeaf.get(placedLeafKey) ?? new Set<string>()
        concrete.add(placement.topic)
        concreteByLeaf.set(placedLeafKey, concrete)
      }
    }
    let canRequestTopics = categories.length > 0
    const pageSize = 20
    for (let offset = 0; offset < categories.length; offset += pageSize) {
      const page: typeof categories = []
      for (const { subdir, roots } of categories.slice(offset, offset + pageSize)) {
        const sourceLeaf = canonicalLeaf(subdir)
        const pending = new Map<string, number>()
        for (const [root, count] of roots) {
          await control.checkpoint()
          const local = await resolveLocalTopic(root, sourceLeaf, { db: this.db, taskId: task.id, cache: leafMemory, checkDirectory })
          if (local) await recordPlacement({ root, sourceLeaf, groupedLeaf: null, subdir, count, unmatched: false, ...local })
          else pending.set(root, count)
        }
        if (pending.size) page.push({ subdir, roots: pending, count: [...pending.values()].reduce((a, b) => a + b, 0) })
      }
      if (page.length === 0) continue
      const summaries = page.map(({ subdir, count }) => ({ subdir, count }))
      const groupings: CategoryGrouping[] = []
      let receivedAlignment = false
      if (canRequestTopics && groupCategories) {
        const endGrouping = scanTiming()?.timeGrouping()
        try {
          groupings.push(...await groupCategories(summaries, [...topics.values()].slice(-24)))
          receivedAlignment = true
        } catch (error) {
          if (error instanceof ScanAbortError) throw error
          receivedAlignment = error instanceof CategoryAlignmentError
          const kind = modelRequestFailure(error)?.kind
          if (kind === 'network' || kind === 'config') {
            canRequestTopics = false
          }
        } finally {
          endGrouping?.()
        }
      }
      await control.checkpoint()

      const grouped = new Set(groupings.map(({ categoryIndex }) => categoryIndex))
      const missing = groupings.length ? summaries.flatMap((summary, index) =>
        grouped.has(index + 1) ? [] : [{ summary, index: index + 1 }]) : []
      if (missing.length > 0 && groupCategories) {
        await control.checkpoint()
        const knownTopics = [...new Set([...topics.values(), ...groupings.map(({ topic }) => topic).filter(isConcreteTopic)])].slice(-24)
        const endGrouping = scanTiming()?.timeGrouping()
        try {
          const recovered = await groupCategories(missing.map(({ summary }) => summary), knownTopics)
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
        } finally {
          endGrouping?.()
        }
        await control.checkpoint()
      }

      const byIndex = indexCategoryGroupings(groupings, page.length)
      for (let index = 0; index < page.length; index += 1) {
        await control.checkpoint()
        const grouping = byIndex.get(index + 1)
        const topic = grouping ? guardModelTopic(grouping.topic) : undefined
        const groupedLeaf = canonicalLeaf(normalizeCategoryName(grouping?.subdir))
        const source = page[index]!
        const sourceLeaf = canonicalLeaf(source.subdir)
        for (const [root, count] of source.roots) {
          await control.checkpoint()
          const input = { root, sourceLeaf, groupedLeaf, topic, subdir: source.subdir, count, unmatched: receivedAlignment && !grouping }
          if (isConcreteTopic(topic)) await recordPlacement(input)
          else deferred.push(input)
        }
      }
    }
    for (const input of deferred) {
      await control.checkpoint()
      await recordPlacement(input)
    }
    return tree
  }

  /** 旧配置或失效端点均按规则分类（BR-08）。 */
  private modelEnabled(config = this.storedModelConfig()): boolean {
    return config.mode === 'local' && isLocalUrl(config.baseUrl) && !isCloudModelName(config.model)
  }

  /* ---------------- 查找与索引（FR-13、FR-14） ---------------- */

  /** FR-13：为授权目录建立/重建检索索引（只读文件，不移动或修改任何内容）。 */
  async buildIndex(input: IndexBuildInput = { roots: [] }): Promise<IndexPage> {
    if (this.indexing || this.maintenance || this.activeExecutions || this.activeReverts.size) {
      throw new DomainError('E_TASK_BUSY', '有索引或文件操作正在进行，请稍后重试')
    }
    this.indexing = true
    try {
      let revision = this.dataRevision
      let exclusions = this.searchExclusions()
      const result = await buildSearchIndex(this.db, this.policy, input, () => {
        if (revision !== this.dataRevision) {
          revision = this.dataRevision
          exclusions = this.searchExclusions()
        }
        return exclusions
      })
      this.dataRevision++
      return result
    } finally {
      this.indexing = false
    }
  }

  private searchExclusions(): Exclusions {
    return mergeSearchExclusions(this.getSettings().exclusionRules)
  }

  /** FR-13：索引状态（每个授权根一条）。 */
  listIndexes(): IndexPage {
    const rows = this.db
      .prepare('SELECT root, COUNT(*) AS total, MAX(updated_at) AS updated FROM index_docs GROUP BY root ORDER BY root')
      .all() as unknown as Array<{ root: string; total: number; updated: string }>
    return {
      items: rows.map((row) => ({
        indexId: rootIndexId(row.root),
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
    if (this.indexing || this.maintenance) throw new DomainError('E_TASK_BUSY', '正在建立索引或维护应用数据')
    const rows = this.db.prepare('SELECT DISTINCT root FROM index_docs').all() as unknown as Array<{ root: string }>
    const target = rows.find((row) => rootIndexId(row.root) === indexId)
    if (!target) throw new DomainError('E_TASK_NOT_FOUND', '索引不存在', { indexId })
    this.db.prepare('DELETE FROM index_docs WHERE root = ?').run(target.root)
    this.dataRevision++
  }

  /** FR-13 / FR-14：检索（已整理记录或已授权索引目录）。只读，不产生写入。 */
  async search(input: SearchInput): Promise<SearchResponse> {
    if (this.maintenance) throw new DomainError('E_TASK_BUSY', '正在维护应用数据')
    const revision = this.dataRevision
    const result = await searchFiles(this.db, this.ops, input, async (query) => {
      const config = this.storedModelConfig()
      if (!this.modelEnabled(config)) return
      const apiKey = this.effectiveApiKey(config)
      if (apiKey === null) return
      return this.modelSupervisor({ baseUrl: config.baseUrl, model: config.model, apiKey }).analyzeSearch?.(query, undefined, input.history)
    }, () => this.searchExclusions())
    if (revision !== this.dataRevision) throw new DomainError('E_TASK_STATE_INVALID', '数据已清除或排除项已变化，请重新查找')
    return result
  }

  async searchResultPath(fileId: string, scope: SearchScope, requireOpenable: boolean): Promise<string> {
    if (this.maintenance) throw new DomainError('E_TASK_BUSY', '正在维护应用数据')
    const revision = this.dataRevision
    const path = await resolveSearchResultPath(this.db, this.ops, fileId, scope, this.policy, this.searchExclusions(), requireOpenable)
    if (revision !== this.dataRevision) throw new DomainError('E_TASK_STATE_INVALID', '检索范围已变化，请重新查找')
    return path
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
        revert: batch.revert ? REVERT_EXPORT_STATUS[batch.revert.result] : '未撤销',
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
    let stored: Partial<Settings> & { maxBatch?: unknown } = {}
    if (row) {
      try {
        stored = JSON.parse(row.value) as Partial<Settings> & { maxBatch?: unknown }
      } catch {
        stored = {}
      }
    }
    // 历史设置中的 maxBatch 已随单批上限取消而失效，读取时忽略。
    delete stored.maxBatch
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
    this.assertAvailable()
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

    if (patch.suggestNamesFromContent !== undefined) {
      if (typeof patch.suggestNamesFromContent !== 'boolean') {
        throw new DomainError('E_INVALID_ARGUMENT', '正文改名建议开关必须为布尔值')
      }
      next.suggestNamesFromContent = patch.suggestNamesFromContent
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
      if (patch.exclusionRules !== undefined) pruneExcludedIndexDocuments(this.db, mergeSearchExclusions(next.exclusionRules))
    })
    if (patch.exclusionRules !== undefined) this.dataRevision++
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
      .prepare(`${TASK_WITH_HISTORY} ${where} ORDER BY created_at DESC LIMIT ?`)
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
         WHERE task_id = ? AND execution_id = ? AND result <> 'pending'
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
         WHERE task_id = ? AND execution_id IS NOT NULL AND result <> 'pending'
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
      .prepare('SELECT id, execution_id, result, finished_at FROM revert_runs WHERE task_id = ? ORDER BY rowid')
      .all(taskId) as unknown as Array<{
      id: string
      execution_id: string
      result: string
      finished_at: string | null
    }>
    const latestUndo = new Map<string, RevertItemDto>()
    const undoRows = this.db.prepare(`
      SELECT i.execution_item_id AS executionItemId, i.result, i.reason, i.code
      FROM revert_runs r JOIN revert_items i ON i.revert_run_id = r.id
      WHERE r.task_id = ? AND r.finished_at IS NOT NULL ORDER BY r.rowid, i.rowid
    `).all(taskId) as unknown as RevertItemDto[]
    for (const item of undoRows) latestUndo.set(item.executionItemId, { ...item })
    const revertByExecution = new Map(revertRows.filter((row) => row.finished_at !== null).map((row) => [row.execution_id, row]))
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
          items: batch.items.flatMap(item => latestUndo.get(item.id) ?? []),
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

  async previewProposalFile(taskId: string, id: string, conflictId?: string) {
    const path = await resolveProposalOpenPath(this.db, this.getTask(taskId), id, this.policy, conflictId)
    return readPreview(path)
  }

  getTask(taskId: string): Task {
    return this.requireTask(taskId)
  }

  deleteTask(taskId: string): { deleted: boolean } {
    const result = withTransaction(this.db, () => this.taskState.deleteUnexecutedTask(taskId))
    this.scans.delete(taskId)
    return result
  }

  getPendingScopeNote(): string {
    return this.journalNote
  }

  private requireTask(taskId: string): Task {
    return this.taskState.requireTask(taskId)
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
    attempted: Boolean(row.attempted),
    requiresRescan: !row.attempted && !row.content_hash,
    confidenceTier: row.confidence_tier as ConfidenceTier,
    keywords: JSON.parse(row.keywords) as string[],
    snippet: row.snippet,
    confidenceEvidence: row.confidence_evidence ? JSON.parse(row.confidence_evidence) : {
      code: 'legacy', source: 'history', snapshot: '', excerpts: [], ruleReason: '旧记录未进行原文核验', modelReason: null,
    },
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

function mapConflictRow(row: ConflictJoinRow): ConflictItem {
  return {
    id: row.id,
    proposalId: row.proposal_id,
    fileName: basename(row.abs_path),
    fromPath: row.abs_path,
    targetPath: row.target_path,
    originalTargetPath: row.original_target_path,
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
