import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { ConfidenceTier, Proposal } from '../src/domain/types.ts'

type SelectionItem = Pick<Proposal, 'status' | 'confidenceTier'>
const scope: { isSelectedByDefault?: (item: SelectionItem) => boolean } = {}
const script = readFileSync(new URL('../src/renderer/selection-policy.js', import.meta.url), 'utf8')
new Function('globalThis', script)(scope)
const { isSelectedByDefault } = scope
assert.ok(typeof isSelectedByDefault === 'function')

test('依据充分的待确认项默认勾选（D-01）', () => {
  assert.equal(isSelectedByDefault({ status: 'pending', confidenceTier: 'high' }), true)
})

test('依据一般的待确认项默认勾选（D-01）', () => {
  assert.equal(isSelectedByDefault({ status: 'pending', confidenceTier: 'medium' }), true)
})

test('需复核的待确认项默认不勾选（BR-24）', () => {
  assert.equal(isSelectedByDefault({ status: 'pending', confidenceTier: 'low' }), false)
})

test('所有非待确认状态在任一档位均不默认勾选（D-01）', () => {
  const statuses = ['confirmed', 'excluded', 'conflict'] as const
  const tiers: ConfidenceTier[] = ['high', 'medium', 'low']
  for (const status of statuses) {
    for (const confidenceTier of tiers) {
      assert.equal(isSelectedByDefault({ status, confidenceTier }), false)
    }
  }
})
