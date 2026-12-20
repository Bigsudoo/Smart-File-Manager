/**
 * FolioMind 领域类型。
 *
 * 字段命名与 `api/oas.yaml` 的 schema 保持一致（camelCase），
 * 需求编号引用自 `docs/srs.md` v1.0。
 */

/** 任务状态机，见 SRS 5.4 与 ADR-002。 */
export type TaskStatus =
  | 'draft'
  | 'authorized'
  | 'scanning'
  | 'analyzing'
  | 'ready'
  | 'executing'
  | 'completed'
  | 'partially_failed'
  | 'cancelled'
  | 'reverted'

/** 建议层状态，见 SRS 3.4.2。 */
export type ProposalStatus = 'pending' | 'confirmed' | 'excluded' | 'conflict'

/** 置信档，默认只勾选 high（SRS D-01）。 */
export type ConfidenceTier = 'high' | 'medium' | 'low'

export type FileType = 'document' | 'archive' | 'image' | 'video' | 'other'

export interface Exclusions {
  dirs: string[]
  keywords: string[]
  extensions: string[]
}

export interface ScopeItem {
  path: string
  fileCount: number
  readable: boolean
}

export interface TaskStats {
  filesScanned: number
  proposalsTotal: number
  proposalsConfirmed: number
  executed: number
  failed: number
}

export interface Task {
  hasExecutionHistory?: boolean
  id: string
  status: TaskStatus
  rangeRoots: ScopeItem[]
  includeTypes: FileType[]
  exclusions: Exclusions
  protectedDirPolicy: 'skip' | 'ask'
  stats: TaskStats
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export interface CreateTaskInput {
  rangeRoots: string[]
  includeTypes?: FileType[]
  exclusions?: Partial<Exclusions>
  protectedDirPolicy?: 'skip' | 'ask'
}

/** 扫描到的文件快照（对应 FileRecord）。 */
export interface ScannedFile {
  contentHash?: string
  absPath: string
  relPath: string
  size: number
  mtimeMs: number
  fileType: FileType
}

/** 分类建议（对应 Proposal）。 */
export interface Proposal {
  id: string
  taskId: string
  fileId: string
  fileName: string
  fileType: FileType
  size: number
  modifiedAt: string
  fromPath: string
  targetPath: string
  status: ProposalStatus
  requiresRescan?: boolean
  attempted?: boolean
  confidenceTier: ConfidenceTier
  confidenceEvidence?: ConfidenceEvidence
  keywords: string[]
  snippet: string
  reason: string
  topic: string | null
  conflictId: string | null
}

export interface ConfidenceExcerpt {
  label: string
  start: number
  end: number
  text: string
  kindEvidence: boolean
}

export interface ConfidenceEvidence {
  code: 'legacy' | 'strongBody' | 'nameAndBody' | 'limitedBody' | 'modelPurpose' | 'unsupported' | 'referenceOnly' | 'conflict' | 'unreadable' | 'template' | 'modelReview' | 'typeFallback' | 'targetInvalid'
  source: 'body' | 'fileName' | 'fileType' | 'modelReason' | 'history'
  snapshot: string
  suggestedDirectory?: string
  fileNameClue?: string
  excerpts: ConfidenceExcerpt[]
  ruleReason: string
  modelReason: string | null
}

export interface ProposalCounts {
  total: number
  pending: number
  confirmed: number
  excluded: number
  needReview: number
  conflict: number
}

export interface ProposalPage {
  items: Proposal[]
  counts: ProposalCounts
  executionReadyCount?: number
  nextCursor: string | null
}

/** PATCH /v1/tasks/{taskId}/proposals 的操作（见 OAS ProposalsPatchRequest）。 */
export type ProposalOperation =
  | { op: 'setTarget'; proposalIds: string[]; targetPath: string }
  | { op: 'confirm'; proposalIds: string[] }
  | { op: 'restore'; proposalIds: string[] }
  | { op: 'unconfirm'; proposalIds: string[] }
  | { op: 'exclude'; proposalIds: string[] }
  | { op: 'rename'; proposalIds: string[]; template: string }
  | { op: 'renameFile'; proposalIds: string[]; fileStem: string }

export interface PatchRejection {
  proposalId: string
  code: string
  message: string
}

export interface PatchResult {
  applied: number
  rejected: PatchRejection[]
  counts: ProposalCounts
}

/**
 * 同名冲突（FR-08、BR-02、DC-06）。
 *
 * 冲突永远由**建议层**产生：目标位置已有同名文件，或同一批次里两条建议抢同一个 targetPath。
 * 冲突只写数据库，解析策略也只改建议层；物理移动仍由执行阶段在事务内完成（BR-01）。
 */
export type ConflictStrategy = 'keepBoth' | 'skipFile' | 'replace'

export interface ConflictFileInfo {
  size: number
  modifiedAt: string
}

export interface ConflictItem {
  originalTargetPath: string | null
  id: string
  proposalId: string
  fileName: string
  fromPath: string
  targetPath: string
  /** 目标位置既有文件的信息；因批次内抢占（DC-06）产生的冲突此项为 null。 */
  existing: ConflictFileInfo | null
  incoming: ConflictFileInfo
  strategy: ConflictStrategy | null
  resolved: boolean
}

export interface ConflictPage {
  items: ConflictItem[]
  nextCursor: string | null
}

export interface ResolveConflictInput {
  stayPeerId?: string
  moveIncoming?: boolean
  strategy: ConflictStrategy
  /** OAS 保留字段：replace 需要它；当前版本 replace 一律返回 E_FEATURE_DISABLED（BR-03）。 */
  confirmReplace?: boolean
}

export type ConflictGroupAction = 'keep' | 'rename' | 'stay'

export interface ConflictGroupEntry {
  proposalId: string
  action: ConflictGroupAction
}

export interface ResolveConflictGroupInput {
  targetPath: string
  entries: ConflictGroupEntry[]
}

export interface ResolveConflictGroupResult {
  items: ConflictItem[]
}

/** 扫描作业状态（OAS ScanJob.status）。 */
export type ScanJobStatus = 'queued' | 'running' | 'paused' | 'cancelling' | 'cancelled' | 'completed' | 'failed'

/** 扫描阶段（OAS ScanJob.phase）。 */
export type ScanPhase = 'enumerating' | 'hashing' | 'parsing' | 'classifying' | 'finalizing'

/** 扫描统计（OAS ScanStats）：succeeded=成功扫描的文件数，skipped=按类型/排除/保护跳过，failed=不可读目录。 */
export interface ScanJobStats {
  succeeded: number
  skipped: number
  failed: number
}

/** 扫描作业快照（OAS ScanJob），供 FR-19 进度轮询与 OAS 响应使用。 */
export interface ScanJob {
  scanId: string
  taskId: string
  status: ScanJobStatus
  phase: ScanPhase
  processed: number
  total: number
  currentPath: string | null
  stats: ScanJobStats
  degradation: string | null
  /** D-04：是否因达到 10 万文件上限而截断。 */
  truncated: boolean
}

/* ---------------- 设置（FR-17，OAS Settings） ---------------- */

export type ModelMode = 'local' | 'cloud'
export type ConflictPolicy = 'skip' | 'rename' | 'ask'
export type ProtectedDirPolicy = 'skip' | 'ask'
export type IncrementalNotify = 'toast' | 'queueOnly' | 'off'

export interface ExclusionRuleItem {
  type: 'dir' | 'keyword' | 'extension'
  value: string
  enabled: boolean
}

export interface Settings {
  modelMode: ModelMode
  conflictPolicy: ConflictPolicy
  /** BR-21 命名模板，占位符：{name} {n} {ext}，必须保留 {n} 与 {ext}。 */
  renameTemplate: string
  suggestNamesFromContent: boolean
  undoWindowHours: number
  protectedDirPolicy: ProtectedDirPolicy
  incrementalNotify: IncrementalNotify
  logRetentionDays: number
  exclusionRules: ExclusionRuleItem[]
}

export interface SettingsPatch {
  modelMode?: ModelMode
  /** 切换到 cloud 时必须为 true（BR-08、PM-04）。 */
  cloudConsent?: boolean
  conflictPolicy?: ConflictPolicy
  renameTemplate?: string
  suggestNamesFromContent?: boolean
  undoWindowHours?: number
  protectedDirPolicy?: ProtectedDirPolicy
  /** 关闭受保护目录默认跳过（改为 ask）时必须为 true（BR-25）。 */
  confirmRisk?: boolean
  incrementalNotify?: IncrementalNotify
  logRetentionDays?: number
  /** 长期排除名单整体替换（FR-03）。 */
  exclusionRules?: ExclusionRuleItem[]
}

/** SRS 6.2 默认值：冲突跳过、撤销 24h、保护目录整体跳过、日志 90 天。 */
export const DEFAULT_SETTINGS: Settings = {
  modelMode: 'local',
  conflictPolicy: 'skip',
  renameTemplate: '{name} ({n}){ext}',
  suggestNamesFromContent: false,
  undoWindowHours: 24,
  protectedDirPolicy: 'skip',
  incrementalNotify: 'toast',
  logRetentionDays: 90,
  exclusionRules: [],
}

/* ---------------- 历史记录（FR-15，OAS TaskPage / ExecutionBatchPage） ---------------- */

export interface ChangeListExport {
  fileName: string
  content: string
  rowCount: number
}

/* ---------------- 重复检测（P1，仅建议，不自动处理） ---------------- */

export interface DuplicateFile {
  fileId: string
  name: string
  path: string
  modifiedAt: string
}

export interface DuplicateGroup {
  size: number
  hash: string
  totalBytes: number
  files: DuplicateFile[]
}

export interface DuplicatePage {
  groups: DuplicateGroup[]
  scannedFiles: number
  hashedFiles: number
  note: string
}

export interface TaskPage {
  items: Task[]
  nextCursor: string | null
}

export interface ExecutionItemDto {
  id: string
  proposalId: string
  fromPath: string
  toPath: string
  result: 'success' | 'failed'
  errorCode: string | null
  message: string | null
}

export interface RevertItemDto {
  executionItemId: string
  result: 'reverted' | 'skipped' | 'failed' | 'notRecoverable'
  reason: string | null
  code: string | null
}

export interface ExecutionBatchRevert {
  items: RevertItemDto[]
  revertId: string
  result: 'completed' | 'partially_completed' | 'failed'
  finishedAt: string | null
}

export interface ExecutionBatch {
  executionId: string
  status: 'completed' | 'partially_failed'
  finishedAt: string | null
  counts: { success: number; failed: number }
  items: ExecutionItemDto[]
  revert: ExecutionBatchRevert | null
}

export interface ExecutionBatchPage {
  items: ExecutionBatch[]
}

/* ---------------- 查找与索引（FR-13、FR-14，OAS Search / Index） ---------------- */

export interface IndexInfo {
  indexId: string
  roots: string[]
  status: 'ready'
  documentCount: number
  updatedAt: string
  error: string | null
}

export interface IndexPage {
  items: IndexInfo[]
}

export interface IndexBuildInput {
  roots: string[]
  rebuild?: boolean
}

export interface SearchScope {
  type: 'records' | 'index'
  roots?: string[]
}

export interface SearchInput {
  history?: string[]
  query: string
  scope: SearchScope
  limit?: number
  strategy?: 'keyword' | 'localModel'
}

export interface SearchItem {
  fileId: string
  name: string
  path: string
  snippet: string
  type: string
  size: number
  modifiedAt: string
  stale: boolean
  actions: string[]
}

export interface SearchResponse {
  items: SearchItem[]
  tookMs: number
  staleCount: number
  note: string
}
