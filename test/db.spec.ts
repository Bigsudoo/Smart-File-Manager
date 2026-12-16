/** 数据库：WAL + 连接级 synchronous=FULL（ADR-001 §3.2、ADR-002 §1）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describeDurability, openDatabase, SCHEMA_VERSION, withTransaction } from '../src/domain/db.ts'
import { cleanup, makeTempDir } from './helpers.ts'

describe('openDatabase', () => {
  it('使用 WAL 且 synchronous=FULL', async () => {
    const dir = await makeTempDir('folio-db-')
    try {
      const db = openDatabase(join(dir, 'folio.db'))
      const durability = describeDurability(db)
      // synchronous: 0=OFF 1=NORMAL 2=FULL 3=EXTRA
      assert.equal(durability.journalMode.toLowerCase(), 'wal')
      assert.equal(durability.synchronous, 2)
      db.close()
    } finally {
      await cleanup(dir)
    }
  })

  it('v5 升级后保留冲突原始路径字段', async () => {
    const dir = await makeTempDir('folio-v5-')
    try {
      const file = join(dir, 'folio.db')
      const first = openDatabase(file)
      first.exec('ALTER TABLE conflicts DROP COLUMN original_target_path; PRAGMA user_version = 5')
      first.close()
      const db = openDatabase(file)
      assert.ok(db.prepare("SELECT 1 FROM pragma_table_info('conflicts') WHERE name='original_target_path'").get())
      db.close()
    } finally {
      await cleanup(dir)
    }
  })

  it('重复打开不会重建表', async () => {
    const dir = await makeTempDir('folio-db-')
    try {
      const file = join(dir, 'folio.db')
      const first = openDatabase(file)
      first.prepare("INSERT INTO settings (key, value) VALUES ('k', 'v')").run()
      first.close()

      const second = openDatabase(file)
      const row = second.prepare("SELECT value FROM settings WHERE key = 'k'").get() as { value: string }
      assert.equal(row.value, 'v')
      second.close()
    } finally {
      await cleanup(dir)
    }
  })

  it('v2 → v3 迁移会补建 conflicts 表（FR-08）', async () => {
    const dir = await makeTempDir('folio-db-')
    try {
      const file = join(dir, 'folio.db')
      const first = openDatabase(file)
      first.exec('DROP TABLE conflicts')
      first.exec('PRAGMA user_version = 2')
      first.close()

      const second = openDatabase(file)
      const table = second
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conflicts'")
        .get() as { name: string } | undefined
      assert.equal(table?.name, 'conflicts')
      const version = second.prepare('PRAGMA user_version').get() as { user_version: number }
      assert.equal(version.user_version, SCHEMA_VERSION, '迁移链应一路升级到当前 schema 版本')
      const indexTable = second
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'index_docs'")
        .get() as { name: string } | undefined
      assert.equal(indexTable?.name, 'index_docs', 'v4 迁移应补建 index_docs')
      second.close()
    } finally {
      await cleanup(dir)
    }
  })

  it('v6 → v7 新增可空证据列，旧记录无引文证据', async () => {
    const dir = await makeTempDir('folio-evidence-migration-')
    try {
      const path = join(dir, 'folio.db')
      const first = openDatabase(path)
      first.exec('ALTER TABLE proposals DROP COLUMN confidence_evidence')
      first.exec('PRAGMA user_version = 6')
      first.close()
      const migrated = openDatabase(path)
      const column = migrated.prepare("SELECT [notnull] AS required FROM pragma_table_info('proposals') WHERE name = 'confidence_evidence'").get()
      assert.equal(column?.required, 0)
      assert.equal(migrated.prepare('PRAGMA user_version').get()?.user_version, SCHEMA_VERSION)
      migrated.close()
    } finally {
      await cleanup(dir)
    }
  })

  it('v4 → v5 迁移会补建 model_cache 表（模型分类缓存）', async () => {
    const dir = await makeTempDir('folio-db-')
    try {
      const file = join(dir, 'folio.db')
      const first = openDatabase(file)
      first.exec('DROP TABLE model_cache')
      first.exec('PRAGMA user_version = 4')
      first.close()

      const second = openDatabase(file)
      const table = second
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'model_cache'")
        .get() as { name: string } | undefined
      assert.equal(table?.name, 'model_cache', 'v5 迁移应补建 model_cache')
      const version = second.prepare('PRAGMA user_version').get() as { user_version: number }
      assert.equal(version.user_version, SCHEMA_VERSION)
      second.close()
    } finally {
      await cleanup(dir)
    }
  })
})

describe('withTransaction', () => {
  it('以 E_INTERNAL 拒绝嵌套调用，并且不执行内层回调', (t) => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())

    assert.throws(() => withTransaction(db, () => withTransaction(db, () => assert.fail('内层回调不应执行'))), {
      code: 'E_INTERNAL',
      message: '事务已在运行：写入函数不得自行开启事务',
    })
    assert.equal(db.isTransaction, false)
  })

  it('内层拒绝时外层保留控制权，回滚后外层写入不可见', (t) => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    db.exec('CREATE TABLE transaction_test (id INTEGER)')
    const rollback = new Error('由外层决定回滚')

    assert.throws(() => withTransaction(db, () => {
      db.exec('INSERT INTO transaction_test VALUES (1)')
      assert.throws(() => withTransaction(db, () => undefined), { code: 'E_INTERNAL' })
      assert.equal(db.isTransaction, true)
      assert.equal(db.prepare('SELECT id FROM transaction_test').get()?.id, 1)
      throw rollback
    }), rollback)
    assert.equal(db.isTransaction, false)
    assert.equal(db.prepare('SELECT id FROM transaction_test').get(), undefined)
  })

  it('单层事务正常提交和回滚', (t) => {
    const db = openDatabase(':memory:')
    t.after(() => db.close())
    db.exec('CREATE TABLE transaction_test (id INTEGER)')

    assert.equal(withTransaction(db, () => {
      db.exec('INSERT INTO transaction_test VALUES (1)')
      return db.isTransaction
    }), true)
    assert.equal(db.isTransaction, false)

    assert.throws(() => withTransaction(db, () => {
      db.exec('INSERT INTO transaction_test VALUES (2)')
      throw new Error('回滚')
    }), /回滚/)
    assert.equal(db.isTransaction, false)
    assert.deepEqual(db.prepare('SELECT id FROM transaction_test ORDER BY id').all().map(({ id }) => id), [1])
  })
})
