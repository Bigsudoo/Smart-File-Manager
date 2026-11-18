/** 数据库：WAL + 连接级 synchronous=FULL（ADR-001 §3.2、ADR-002 §1）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describeDurability, openDatabase, SCHEMA_VERSION } from '../src/domain/db.ts'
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
