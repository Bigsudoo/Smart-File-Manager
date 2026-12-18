import { join } from 'node:path'
import { confirmedLeaves, dominantTopicFor, userChosenTopics, type ConfirmedLeafCache } from './category-memory.ts'
import { chooseCategoryDirectory, isBroadCategoryLeaf, isConcreteTopic, isUsableCategoryLeaf, LEAF_TOPICS, OTHER_TOPIC } from './category-topics.ts'
import { UNCLASSIFIED_GROUP } from './classify.ts'
import type { Database } from './db.ts'

type LocalTopicSource = 'user' | 'dominant' | 'mapped'

export interface CategoryPlacement {
  targetDir: string
  topic: string
  leaf: string | null
  broadLeaf?: boolean
  reusedLeaf?: boolean
  fallback?: 'history' | 'default'
  topicSource?: 'batch' | LocalTopicSource
}

export interface CategoryPlacementInput {
  root: string
  sourceLeaf: string
  groupedLeaf: string | null
  topic: string | undefined
  topicSource?: LocalTopicSource
}

export async function resolveLocalTopic(
  root: string, leaf: string,
  options: { db?: Database; taskId: string; cache: ConfirmedLeafCache; checkDirectory?: (path: string) => Promise<boolean> },
): Promise<{ topic: string; topicSource: LocalTopicSource } | undefined> {
  if (isBroadCategoryLeaf(leaf)) return
  const preset = LEAF_TOPICS.get(leaf)
  if (preset) return { topic: preset, topicSource: 'mapped' }
  const { db, taskId, cache, checkDirectory } = options
  const chosen = db && userChosenTopics(db, taskId, root, leaf, cache)
  if (chosen && (!checkDirectory || await checkDirectory(join(root, chosen, leaf)))) {
    return { topic: chosen, topicSource: 'user' }
  }
  // 旧版把课程作业放入办公目录的自动历史不能覆盖预设教学归属。
  const dominant = leaf !== '作业' && db && dominantTopicFor(db, taskId, root, leaf, cache)
  if (dominant && (!checkDirectory || await checkDirectory(join(root, dominant, leaf)))) {
    return { topic: dominant, topicSource: 'dominant' }
  }
}

export async function placeCategory(
  { root, sourceLeaf, groupedLeaf, topic, topicSource: localSource }: CategoryPlacementInput,
  context: {
    db: Database
    taskId: string
    cache: ConfirmedLeafCache
    batchTopics?: ReadonlySet<string>
    checkDirectory: (path: string) => Promise<boolean>
  },
): Promise<CategoryPlacement | undefined> {
  const { db, taskId, cache, batchTopics, checkDirectory } = context
  const explicit = isConcreteTopic(topic) ? topic : undefined
  const leaf = !topic || (explicit && (!groupedLeaf || groupedLeaf === explicit || groupedLeaf === UNCLASSIFIED_GROUP))
    ? sourceLeaf : groupedLeaf
  const fallback = isUsableCategoryLeaf(leaf) ? OTHER_TOPIC : UNCLASSIFIED_GROUP
  const broadLeaf = isBroadCategoryLeaf(leaf) || isBroadCategoryLeaf(sourceLeaf)
  // 「报告」只描述形式。模型给出这个通用名时，保留大类落点，具体用途由用户指定。
  const genericReport = leaf === '报告'
  const usableLeaf = !broadLeaf && !genericReport && isUsableCategoryLeaf(leaf) ? leaf : null
  const mayInfer = !explicit && topic !== UNCLASSIFIED_GROUP && usableLeaf !== null && usableLeaf !== '作业'
  const batchTopic = mayInfer && batchTopics?.size === 1 ? [...batchTopics][0] : undefined
  const dominant = mayInfer && usableLeaf !== null && !batchTopic
    ? dominantTopicFor(db, taskId, root, usableLeaf, cache) : undefined
  const concrete = explicit ?? batchTopic ?? dominant
  const topicSource = localSource ?? (batchTopic ? 'batch' : dominant ? 'dominant' : undefined)
  const owner = usableLeaf && LEAF_TOPICS.get(usableLeaf)
  for (const parent of new Set([owner || concrete, fallback])) {
    if (!parent) continue
    const inferred = parent === concrete ? topicSource : undefined
    const confirmed = usableLeaf !== null && isConcreteTopic(parent) &&
      confirmedLeaves(db, taskId, root, parent, cache).has(usableLeaf.toLowerCase())
    const targetDir = await chooseCategoryDirectory(root, parent, usableLeaf, checkDirectory)
    if (!targetDir) continue
    return {
      targetDir, topic: parent, leaf: usableLeaf,
      broadLeaf, reusedLeaf: confirmed && owner === parent, topicSource: inferred,
      fallback: inferred ? undefined : confirmed ? 'history' : parent === topic ? undefined : 'default',
    }
  }
}
