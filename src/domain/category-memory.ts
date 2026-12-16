import { basename, dirname, isAbsolute } from 'node:path'
import { canonicalLeaf, isConcreteTopic, isUsableCategoryLeaf } from './category-topics.ts'
import type { Database } from './db.ts'
import { normalizeCategoryName } from './model.ts'
import { foldPath } from './paths.ts'

type LeavesByTopic = Map<string, Set<string>>
interface ConfirmedLeafHistory {
  byTopic: LeavesByTopic
  topicCountsByLeaf: Map<string, Map<string, number>>
  userCountsByLeaf: Map<string, Map<string, number>>
}
export type ConfirmedLeafCache = Map<string, ConfirmedLeafHistory>

function readConfirmedLeaves(db: Database, taskId: string, root: string): ConfirmedLeafHistory {
  const rows = db.prepare(`
    SELECT e.task_id, e.to_path, instr(p.reason, '目标目录由用户指定') > 0 AS user_chosen
    FROM execution_items e JOIN proposals p ON p.id = e.proposal_id
    WHERE e.result = 'success' AND p.status = 'confirmed' AND e.task_id <> ?
      AND e.task_id IN (SELECT task_id FROM scope_items WHERE path = ? COLLATE NOCASE)
      AND instr(p.reason, '文件名由用户指定') = 0
      AND NOT EXISTS (SELECT 1 FROM revert_runs r WHERE r.id = e.execution_id)
      AND COALESCE((SELECT j.state FROM journal j WHERE j.execution_item_id = e.id ORDER BY j.seq DESC LIMIT 1), '') <> 'unknown'
      AND e.id NOT IN (
        SELECT r.execution_item_id FROM revert_items r WHERE r.result = 'reverted'
      )
  `).iterate(taskId, root) as Iterable<{ task_id: string; to_path: string; user_chosen: number }>

  const byTopic: LeavesByTopic = new Map()
  const topicCountsByLeaf: ConfirmedLeafHistory['topicCountsByLeaf'] = new Map()
  const userCountsByLeaf: ConfirmedLeafHistory['userCountsByLeaf'] = new Map()
  const countedUserTasks = new Set<string>()
  const rootKey = foldPath(root)
  for (const { task_id: previousTask, to_path: target, user_chosen: userChosen } of rows) {
    if (!isAbsolute(target)) continue
    const directory = dirname(target)
    const parent = dirname(directory)
    const topic = basename(parent)
    const leaf = normalizeCategoryName(basename(directory))
    if (foldPath(dirname(parent)) !== rootKey || !isConcreteTopic(topic) || !isUsableCategoryLeaf(leaf) || leaf === topic) continue
    if (!userChosen) {
      const leaves = byTopic.get(topic) ?? new Set<string>()
      leaves.add(leaf.toLowerCase())
      byTopic.set(topic, leaves)
    }
    const leafKey = canonicalLeaf(leaf).toLowerCase()
    if (userChosen) {
      const key = JSON.stringify([previousTask, leafKey, topic])
      if (countedUserTasks.has(key)) continue
      countedUserTasks.add(key)
    }
    const countsByLeaf = userChosen ? userCountsByLeaf : topicCountsByLeaf
    const topicCounts = countsByLeaf.get(leafKey) ?? new Map<string, number>()
    topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1)
    countsByLeaf.set(leafKey, topicCounts)
  }
  return { byTopic, topicCountsByLeaf, userCountsByLeaf }
}

function confirmedHistory(db: Database, taskId: string, root: string, cache?: ConfirmedLeafCache): ConfirmedLeafHistory {
  const key = foldPath(root)
  const history = cache?.get(key) ?? readConfirmedLeaves(db, taskId, root)
  cache?.set(key, history)
  return history
}

/** 一次扫描内按授权根缓存所有大类，命中查询和空查询都只读库一次。 */
export function confirmedLeaves(db: Database, taskId: string, root: string, topic: string, cache?: ConfirmedLeafCache): Set<string> {
  if (!isConcreteTopic(topic)) return new Set()
  return confirmedHistory(db, taskId, root, cache).byTopic.get(topic) ?? new Set()
}

export function hasConfirmedTopicFor(db: Database, taskId: string, root: string, leaf: string, cache?: ConfirmedLeafCache): boolean {
  return confirmedHistory(db, taskId, root, cache).topicCountsByLeaf.has(canonicalLeaf(leaf).toLowerCase())
}

/** FR-06：至少两个独立任务的成功手工指定才形成偏好。并列时继续使用常规落位。 */
export function userChosenTopics(db: Database, taskId: string, root: string, leaf: string, cache?: ConfirmedLeafCache): string | undefined {
  const counts = confirmedHistory(db, taskId, root, cache).userCountsByLeaf.get(canonicalLeaf(leaf).toLowerCase())
  if (!counts) return undefined
  const [best, next] = [...counts].sort((a, b) => b[1] - a[1])
  if (best && best[1] >= 2 && best[1] !== next?.[1]) return best[0]
}

export function dominantTopicFor(db: Database, taskId: string, root: string, leaf: string, cache?: ConfirmedLeafCache): string | undefined {
  const counts = confirmedHistory(db, taskId, root, cache).topicCountsByLeaf.get(canonicalLeaf(leaf).toLowerCase())
  if (!counts) return undefined
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0)
  if (total < 3) return undefined
  return [...counts].find(([, count]) => count * 5 >= total * 4)?.[0]
}
