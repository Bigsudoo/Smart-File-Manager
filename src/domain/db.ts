/**
 * SQLite 数据访问层。
 *
 * 依据 docs/adr/001 决策三：单文件 SQLite、WAL、单写者、连接级 synchronous=FULL。
 * 驱动使用 Node 22 内置的 `node:sqlite`（实验特性），因此主进程无需原生依赖；
 * 若 Electron 内置 Node 版本不提供该模块，按 ADR-001 的替换策略换成 better-sqlite3，
 * 本文件的接口保持不变。
 */

import { DatabaseSync } from 'node:sqlite'
import { DomainError } from './errors.ts'

export type Database = DatabaseSync

export const SCHEMA_VERSION = 7

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  range_roots TEXT NOT NULL,
  include_types TEXT NOT NULL,
  exclusions TEXT NOT NULL,
  protected_dir_policy TEXT NOT NULL DEFAULT 'skip',
  stats TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS scope_items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  file_count INTEGER NOT NULL DEFAULT 0,
  readable INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  abs_path TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  content_hash TEXT,
  file_type TEXT NOT NULL,
  parse_status TEXT NOT NULL DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  action TEXT NOT NULL DEFAULT 'move',
  target_path TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  snippet TEXT NOT NULL DEFAULT '',
  confidence_evidence TEXT,
  confidence_tier TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT NOT NULL DEFAULT '',
  topic TEXT,
  conflict_id TEXT
);

CREATE TABLE IF NOT EXISTS execution_items (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES proposals(id),
  execution_id TEXT,
  from_path TEXT NOT NULL,
  to_path TEXT NOT NULL,
  result TEXT NOT NULL,
  error_code TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS revert_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  execution_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  result TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS revert_items (
  id TEXT PRIMARY KEY,
  revert_run_id TEXT NOT NULL REFERENCES revert_runs(id) ON DELETE CASCADE,
  execution_item_id TEXT NOT NULL,
  result TEXT NOT NULL,
  reason TEXT,
  code TEXT
);

CREATE TABLE IF NOT EXISTS journal (
  id TEXT PRIMARY KEY,
  execution_item_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op TEXT NOT NULL,
  state TEXT NOT NULL,
  mode TEXT NOT NULL,
  from_path TEXT NOT NULL,
  to_path TEXT NOT NULL,
  tmp_path TEXT,
  content_hash TEXT,
  error_code TEXT,
  reason TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_journal_item ON journal(execution_item_id, seq);
CREATE INDEX IF NOT EXISTS idx_proposals_task ON proposals(task_id, status);
CREATE INDEX IF NOT EXISTS idx_files_task ON files(task_id);

-- v3：同名冲突清单（FR-08、BR-02、DC-06）。冲突只属于建议层，不记录任何物理写入。
CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  target_path TEXT NOT NULL,
  original_target_path TEXT,
  existing_size INTEGER,
  existing_mtime_ms INTEGER,
  strategy TEXT,
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conflicts_task ON conflicts(task_id, resolved);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- v4：检索索引（FR-13、FR-14）。只存检索元数据与片段，不存文件正文副本。
CREATE TABLE IF NOT EXISTS index_docs (
  id TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  file_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  snippet TEXT NOT NULL DEFAULT '',
  tokens TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_index_docs_root ON index_docs(root);
CREATE INDEX IF NOT EXISTS idx_index_docs_path ON index_docs(path);

-- v5：模型分类缓存（键 = 模型输入摘要；只存已校验的分类结果，不存正文与绝对路径）。
CREATE TABLE IF NOT EXISTS model_cache (
  cache_key TEXT PRIMARY KEY,
  prompt_version TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_cache_created ON model_cache(created_at);
`

/**
 * 打开数据库并应用 PRAGMA。
 *
 * synchronous=FULL 是**连接级**设置（ADR-001 §3.2 的修正结论），
 * 保证 JournalEntry 的 prepare 行在返回前已 fsync。
 */
export function openDatabase(filePath: string): Database {
  const db = new DatabaseSync(filePath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  db.exec('CREATE INDEX IF NOT EXISTS idx_execution_items_task_proposal ON execution_items(task_id, proposal_id)')
  return db
}

/** 读取数据库实际 schema 版本（PRAGMA user_version）；健康检查与迁移测试共用。 */
export function readSchemaVersion(db: Database): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined
  return row?.user_version ?? 0
}

function migrate(db: Database): void {
  let version = readSchemaVersion(db)
  if (version === 0) {
    runInMigration(db, () => {
      db.exec(SCHEMA)
    }, SCHEMA_VERSION)
    return
  }
  if (version === 1) {
    // v2：撤销需要批次标识与撤销记录（SRS 5.2 RevertRun / RevertItem）。
    runInMigration(db, () => {
      db.exec('ALTER TABLE execution_items ADD COLUMN execution_id TEXT')
      db.exec(`
        CREATE TABLE IF NOT EXISTS revert_runs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          execution_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          result TEXT NOT NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE TABLE IF NOT EXISTS revert_items (
          id TEXT PRIMARY KEY,
          revert_run_id TEXT NOT NULL REFERENCES revert_runs(id) ON DELETE CASCADE,
          execution_item_id TEXT NOT NULL,
          result TEXT NOT NULL,
          reason TEXT,
          code TEXT
        );
      `)
    }, 2)
    version = 2
  }
  if (version === 2) {
    // v3：同名冲突清单（FR-08、BR-02、DC-06）。
    runInMigration(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conflicts (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
          target_path TEXT NOT NULL,
          existing_size INTEGER,
          existing_mtime_ms INTEGER,
          strategy TEXT,
          resolved INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_conflicts_task ON conflicts(task_id, resolved);
      `)
    }, 3)
    version = 3
  }
  if (version === 3) {
    // v4：检索索引（FR-13、FR-14）。
    runInMigration(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS index_docs (
          id TEXT PRIMARY KEY,
          root TEXT NOT NULL,
          path TEXT NOT NULL,
          name TEXT NOT NULL,
          file_type TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms INTEGER NOT NULL,
          snippet TEXT NOT NULL DEFAULT '',
          tokens TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          stale INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_index_docs_root ON index_docs(root);
        CREATE INDEX IF NOT EXISTS idx_index_docs_path ON index_docs(path);
      `)
    }, 4)
    version = 4
  }
  if (version === 4) {
    // v5：模型分类缓存（ADR-004）。键为模型输入摘要，只存已校验的分类结果。
    runInMigration(db, () => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS model_cache (
          cache_key TEXT PRIMARY KEY,
          prompt_version TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_model_cache_created ON model_cache(created_at);
      `)
    }, 5)
    version = 5
  }
  if (version === 5) {
    runInMigration(db, () => {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('conflicts') WHERE name = 'original_target_path'").get()) {
        db.exec('ALTER TABLE conflicts ADD COLUMN original_target_path TEXT')
      }
      db.exec("UPDATE conflicts SET original_target_path = target_path WHERE resolved = 0 OR strategy = 'skipFile'")
    }, 6)
    version = 6
  }
  if (version === 6) {
    runInMigration(db, () => {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('proposals') WHERE name = 'confidence_evidence'").get()) {
        db.exec('ALTER TABLE proposals ADD COLUMN confidence_evidence TEXT')
      }
    }, 7)
    version = 7
  }
  if (version !== SCHEMA_VERSION) {
    throw new DomainError('E_INTERNAL', `数据库版本不匹配：期望 ${SCHEMA_VERSION}，实际 ${version}`)
  }
}

function runInMigration(db: Database, fn: () => void, targetVersion: number): void {
  db.exec('BEGIN')
  try {
    fn()
    db.exec(`PRAGMA user_version = ${targetVersion}`)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** 在单个事务中执行；回调抛出异常时回滚。 */
export function withTransaction<T>(db: Database, fn: () => T): T {
  if (db.isTransaction) throw new DomainError('E_INTERNAL', '事务已在运行：写入函数不得自行开启事务')
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // ROLLBACK 失败说明事务已结束，向上抛出原始错误更有价值。
    }
    throw error
  }
}

/** 断言数据库处于 WAL + FULL 模式，供启动自检与测试使用。 */
export function describeDurability(db: Database): { journalMode: string; synchronous: number } {
  const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string } | undefined
  const sync = db.prepare('PRAGMA synchronous').get() as { synchronous: number } | undefined
  return { journalMode: mode?.journal_mode ?? 'unknown', synchronous: sync?.synchronous ?? -1 }
}
