/**
 * 契约一致性：OAS ↔ 路由表 ↔ 通道映射（AGENTS.md §5 契约先行）。
 *
 * 方向约束：
 * - 每条已实现路由都必须在 OAS 里存在同方法、同路径、同 operationId 的条目；
 * - 通道映射只允许声明 OAS 中真实存在的路径与 operationId。
 *
 * 未实现但已声明的 OAS 操作（扫描控制、搜索、设置等）不在此断言范围内，
 * 它们属于待实现清单，不能假装已实现。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { ROUTES } from '../src/main/routes.ts'
import { OAS_PATHS } from '../src/ipc/channels.ts'

interface OasEntry {
  method: string
  path: string
  operationId: string | null
}

async function parseOas(): Promise<OasEntry[]> {
  const text = await readFile(new URL('../api/oas.yaml', import.meta.url), 'utf8')
  const entries: OasEntry[] = []
  let currentPath: string | null = null
  let current: OasEntry | null = null

  for (const raw of text.split(/\r?\n/)) {
    const pathMatch = /^ {2}(\/v1\/\S+):\s*$/.exec(raw)
    if (pathMatch) {
      currentPath = pathMatch[1]!
      current = null
      continue
    }
    const methodMatch = /^ {4}(get|post|patch|delete|put):\s*$/.exec(raw)
    if (methodMatch && currentPath !== null) {
      current = { method: methodMatch[1]!.toUpperCase(), path: currentPath, operationId: null }
      entries.push(current)
      continue
    }
    const opMatch = /^ {6}operationId:\s*(\S+)/.exec(raw)
    if (opMatch && current !== null) {
      current.operationId = opMatch[1]!
    }
  }
  return entries
}

describe('契约一致性（OAS ↔ 路由 ↔ 通道）', () => {
  it('每条已实现路由都能在 OAS 中找到同方法、同路径、同 operationId 的条目', async () => {
    const oas = await parseOas()
    assert.ok(oas.length > 0, 'OAS 解析失败')

    for (const route of ROUTES) {
      const hit = oas.find((entry) => entry.method === route.method && entry.path === route.path)
      assert.ok(hit, `OAS 缺少 ${route.method} ${route.path}（operationId=${route.operationId}）`)
      assert.equal(hit.operationId, route.operationId, `${route.method} ${route.path} 的 operationId 与 OAS 不一致`)
    }
  })

  it('通道映射只声明真实存在的 OAS 路径与 operationId', async () => {
    const oas = await parseOas()
    for (const [operationId, path] of Object.entries(OAS_PATHS)) {
      assert.ok(
        oas.some((entry) => entry.path === path),
        `通道 ${operationId} 的路径 ${path} 不在 OAS 中`,
      )
      assert.ok(
        oas.some((entry) => entry.operationId === operationId),
        `OAS 中不存在 operationId=${operationId}`,
      )
    }
  })

  it('冲突接口已登记（FR-08）', () => {
    const ids = ROUTES.map((route) => route.operationId)
    assert.ok(ids.includes('listConflicts'))
    assert.ok(ids.includes('resolveConflict'))
  })

  it('查找策略是可选字段，已有调用默认使用关键词（FR-13）', async () => {
    const text = await readFile(new URL('../api/oas.yaml', import.meta.url), 'utf8')
    const block = text.slice(text.indexOf('    SearchRequest:'), text.indexOf('    SearchItem:'))
    assert.match(block, /required: \[query, scope\]/)
    assert.match(block, /history:[^]*?maxItems: 6\s+items:\s+type: string\s+minLength: 1\s+maxLength: 200/)
    assert.match(block, /strategy:\s+type: string\s+enum: \[keyword, localModel\]\s+default: keyword/)
  })

  it('D-01：建议契约区分引文、来源、定档原因和模型理由', async () => {
    const text = await readFile(new URL('../api/oas.yaml', import.meta.url), 'utf8')
    const evidence = text.slice(text.indexOf('    ConfidenceEvidence:'), text.indexOf('    ConfidenceTier:'))
    assert.match(evidence, /modelPurpose/)
    assert.match(evidence, /suggestedDirectory:\s+type: string/)
    assert.match(evidence, /required: \[code, source, snapshot, excerpts, ruleReason, modelReason\]/)
    assert.match(evidence, /required: \[label, start, end, text, kindEvidence\]/)
    assert.match(evidence, /enum: \[body, fileName, fileType, modelReason, history\]/)
    assert.match(text, /confidenceEvidence:\s+\$ref: '#\/components\/schemas\/ConfidenceEvidence'/)
  })

  it('Health schema 暴露真实模型状态字段（防契约漂移）', async () => {
    const text = await readFile(new URL('../api/oas.yaml', import.meta.url), 'utf8')
    const start = text.indexOf('    Health:')
    const end = text.indexOf('    IndexInfo:')
    assert.ok(start > 0 && end > start, 'OAS 中应存在 Health schema 且位于 IndexInfo 之前')
    const block = text.slice(start, end)
    // 实现会返回真实模式（含 rules）与 hasKey；schema 必须先行更新，否则就是静默违约。
    assert.match(block, /enum: \[rules, local, cloud\]/)
    assert.match(block, /hasKey:/)
  })
})

it('FR-15、FR-17：任务返回执行历史标记，批次包含逐文件撤销结果', async () => {
  const text = await readFile(new URL('../api/oas.yaml', import.meta.url), 'utf8')
  assert.match(text, /    Task:[\s\S]*?hasExecutionHistory:\s+type: boolean/)
  assert.match(text.slice(text.indexOf('    ExecutionBatch:'), text.indexOf('    ExecutionBatchPage:')), /revert:[\s\S]*?schemas\/RevertItem/)
})

it('FR-01：目录拖放仅提供初始位置，选中与取消仍使用原选择器契约', async () => {
  const text = await readFile(new URL('../api/oas.yaml', import.meta.url), 'utf8')
  const picker = text.split('  /v1/system/pick-directory:')[1]!.split('\n  /v1/')[0]!
  assert.match(picker, /initialDirectory:\s+type: string/)
  assert.match(picker, /canceled=true, path=null, paths=\[\]/)
})
