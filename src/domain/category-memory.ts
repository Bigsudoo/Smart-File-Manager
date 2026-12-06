import { basename, dirname, isAbsolute } from 'node:path'
import { CATEGORY_TOPICS, isConcreteTopic, isUsableCategoryLeaf } from './category-topics.ts'
import type { Database } from './db.ts'
import { normalizeCategoryName } from './model.ts'
import { foldPath } from './paths.ts'

type LeavesByTopic = Map<string, Set<string>>
export type ConfirmedLeafCache = Map<string, LeavesByTopic>

function readConfirmedLeaves(db: Database, taskId: string, root: string): LeavesByTopic {
  const rows = db.prepare(`
    SELECT DISTINCT e.to_path
    FROM execution_items e JOIN proposals p ON p.id = e.proposal_id
    WHERE e.result = 'success' AND p.status = 'confirmed' AND e.task_id <> ?
      AND e.task_id IN (SELECT task_id FROM scope_items WHERE path = ? COLLATE NOCASE)
      AND instr(p.reason, '目标目录由用户指定') = 0
      AND instr(p.reason, '文件名由用户指定') = 0
      AND e.id NOT IN (
        SELECT r.execution_item_id FROM revert_items r WHERE r.result = 'reverted'
      )
  `).iterate(taskId, root) as Iterable<{ to_path: string }>

  const byTopic: LeavesByTopic = new Map()
  const rootKey = foldPath(root)
  for (const { to_path: target } of rows) {
    if (!isAbsolute(target)) continue
    const directory = dirname(target)
    const parent = dirname(directory)
    const topic = basename(parent)
    const leaf = normalizeCategoryName(basename(directory))
    if (foldPath(dirname(parent)) !== rootKey || !isConcreteTopic(topic) || !isUsableCategoryLeaf(leaf) || leaf === topic) continue
    const leaves = byTopic.get(topic) ?? new Set<string>()
    leaves.add(leaf.toLowerCase())
    byTopic.set(topic, leaves)
  }
  return byTopic
}

/** 一次扫描内按授权根缓存所有大类，命中查询和空查询都只读库一次。 */
export function confirmedLeaves(db: Database, taskId: string, root: string, topic: string, cache?: ConfirmedLeafCache): Set<string> {
  if (!isConcreteTopic(topic)) return new Set()
  const key = foldPath(root)
  const byTopic = cache?.get(key) ?? readConfirmedLeaves(db, taskId, root)
  cache?.set(key, byTopic)
  return byTopic.get(topic) ?? new Set()
}

export function confirmedLeafTopic(db: Database, taskId: string, root: string, leaf: string, cache: ConfirmedLeafCache): string | undefined {
  if (!isUsableCategoryLeaf(leaf)) return undefined
  const matches = CATEGORY_TOPICS.filter((topic) => confirmedLeaves(db, taskId, root, topic, cache).has(leaf.toLowerCase()))
  return matches.length === 1 ? matches[0] : undefined
}
