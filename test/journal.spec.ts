/** 事务日志状态机：合法迁移、终态、恢复扫描（ADR-002 §2）。 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase } from '../src/domain/db.ts'
import { IllegalTransitionError, Journal } from '../src/domain/journal.ts'

function setup(): { journal: Journal; close: () => void } {
  const db = openDatabase(':memory:')
  return { journal: new Journal(db), close: () => db.close() }
}

describe('Journal 状态机', () => {
  it('prepare → applied → committed 正常推进', () => {
    const { journal, close } = setup()
    try {
      journal.append({ executionItemId: 'e1', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'D:\\a', toPath: 'D:\\b', contentHash: 'h1' })
      journal.append({ executionItemId: 'e1', op: 'move', state: 'applied', mode: 'rename', fromPath: 'D:\\a', toPath: 'D:\\b', contentHash: 'h1' })
      const last = journal.append({ executionItemId: 'e1', op: 'move', state: 'committed', mode: 'rename', fromPath: 'D:\\a', toPath: 'D:\\b', contentHash: 'h1' })
      assert.equal(last.state, 'committed')
      assert.equal(last.seq, 3)
      assert.equal(journal.latest('e1')?.state, 'committed')
    } finally {
      close()
    }
  })

  it('首次写入必须是 prepare', () => {
    const { journal, close } = setup()
    try {
      assert.throws(
        () => journal.append({ executionItemId: 'e2', op: 'move', state: 'committed', mode: 'rename', fromPath: 'a', toPath: 'b' }),
        IllegalTransitionError,
      )
    } finally {
      close()
    }
  })

  it('committed 是终态，不可再迁移', () => {
    const { journal, close } = setup()
    try {
      journal.append({ executionItemId: 'e3', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'a', toPath: 'b' })
      journal.append({ executionItemId: 'e3', op: 'move', state: 'applied', mode: 'rename', fromPath: 'a', toPath: 'b' })
      journal.append({ executionItemId: 'e3', op: 'move', state: 'committed', mode: 'rename', fromPath: 'a', toPath: 'b' })
      assert.throws(
        () => journal.append({ executionItemId: 'e3', op: 'move', state: 'unknown', mode: 'rename', fromPath: 'a', toPath: 'b' }),
        IllegalTransitionError,
      )
    } finally {
      close()
    }
  })

  it('rolledBack 之后不允许继续', () => {
    const { journal, close } = setup()
    try {
      journal.append({ executionItemId: 'e4', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'a', toPath: 'b' })
      journal.append({ executionItemId: 'e4', op: 'move', state: 'rolledBack', mode: 'rename', fromPath: 'a', toPath: 'b', errorCode: 'E_FILE_OCCUPIED' })
      assert.throws(
        () => journal.append({ executionItemId: 'e4', op: 'move', state: 'applied', mode: 'rename', fromPath: 'a', toPath: 'b' }),
        IllegalTransitionError,
      )
    } finally {
      close()
    }
  })

  it('unknown 只能由用户确认消解（TR-07）', () => {
    const { journal, close } = setup()
    try {
      journal.append({ executionItemId: 'e5', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'a', toPath: 'b' })
      journal.append({ executionItemId: 'e5', op: 'move', state: 'unknown', mode: 'rename', fromPath: 'a', toPath: 'b', reason: '现场不符' })
      assert.throws(
        () => journal.append({ executionItemId: 'e5', op: 'move', state: 'rolledBack', mode: 'rename', fromPath: 'a', toPath: 'b', actor: 'recovery' }),
        IllegalTransitionError,
      )
      const resolved = journal.append({
        executionItemId: 'e5', op: 'move', state: 'rolledBack', mode: 'rename', fromPath: 'a', toPath: 'b', actor: 'user', reason: '人工确认',
      })
      assert.equal(resolved.actor, 'user')
    } finally {
      close()
    }
  })

  it('日志追加式写入：行数等于写入次数', () => {
    const { journal, close } = setup()
    try {
      journal.append({ executionItemId: 'e6', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'a', toPath: 'b' })
      journal.append({ executionItemId: 'e6', op: 'move', state: 'applied', mode: 'rename', fromPath: 'a', toPath: 'b' })
      assert.equal(journal.countAll(), 2)
    } finally {
      close()
    }
  })

  it('listPending 只返回 prepare/applied 的最新行', () => {
    const { journal, close } = setup()
    try {
      journal.append({ executionItemId: 'p1', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'a', toPath: 'b' })
      journal.append({ executionItemId: 'p2', op: 'move', state: 'prepare', mode: 'copy', fromPath: 'c', toPath: 'd' })
      journal.append({ executionItemId: 'p2', op: 'copy', state: 'applied', mode: 'copy', fromPath: 'c', toPath: 'd' })
      journal.append({ executionItemId: 'p3', op: 'move', state: 'prepare', mode: 'rename', fromPath: 'e', toPath: 'f' })
      journal.append({ executionItemId: 'p3', op: 'move', state: 'rolledBack', mode: 'rename', fromPath: 'e', toPath: 'f' })
      const pending = journal.listPending()
      assert.deepEqual(pending.map((row) => row.executionItemId).sort(), ['p1', 'p2'])
      assert.equal(pending.find((row) => row.executionItemId === 'p2')?.state, 'applied')
    } finally {
      close()
    }
  })
})
