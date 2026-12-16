import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { confirmedLeaves, dominantTopicFor, hasConfirmedTopicFor, userChosenTopics, type ConfirmedLeafCache } from './category-memory.ts'
import { CATEGORY_TOPICS, chooseCategoryDirectory, FOLDED_PRESET_SUBDIRS, isBroadCategoryLeaf, isConcreteTopic, isUsableCategoryLeaf, LEAF_TOPICS, OTHER_TOPIC } from './category-topics.ts'
import { UNCLASSIFIED_GROUP } from './classify.ts'
import type { Database } from './db.ts'
import { foldPath } from './paths.ts'

type LocalTopicSource = 'user' | 'dominant' | 'mapped'

export interface CategoryPlacement {
  targetDir: string
  topic: string
  leaf: string | null
  broadLeaf?: boolean
  compacted?: boolean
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
  const topic = LEAF_TOPICS.get(leaf)
  if (topic && (!checkDirectory || await checkDirectory(join(root, topic, leaf)))) return { topic, topicSource: 'mapped' }
}

async function hasNestedCategoryDirectory(
  root: string, leaf: string, checkDirectory: (path: string) => Promise<boolean>,
): Promise<boolean> {
  const checks = CATEGORY_TOPICS.filter(isConcreteTopic).map(async (topic) => {
    const path = join(root, topic, leaf)
    return await checkDirectory(path) && await lstat(path).then((entry) => entry.isDirectory(), () => false)
  })
  return (await Promise.all(checks)).some(Boolean)
}

export async function placeCategory(
  { root, sourceLeaf, groupedLeaf, topic, topicSource: localSource }: CategoryPlacementInput,
  context: {
    db: Database
    taskId: string
    cache: ConfirmedLeafCache
    modelGrouping: boolean
    batchTopics?: ReadonlySet<string>
    checkDirectory: (path: string) => Promise<boolean>
    nestedDirectoryChecks: Map<string, Promise<boolean>>
  },
): Promise<CategoryPlacement | undefined> {
  const { db, taskId, cache, batchTopics, checkDirectory, modelGrouping, nestedDirectoryChecks } = context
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
  let blockPresetRoot = false
  if ((topic === OTHER_TOPIC || !modelGrouping) && usableLeaf !== null && FOLDED_PRESET_SUBDIRS.has(usableLeaf.toLowerCase())) {
    blockPresetRoot = Boolean(batchTopics?.size) || hasConfirmedTopicFor(db, taskId, root, usableLeaf, cache)
    if (!blockPresetRoot) {
      const key = foldPath(join(root, usableLeaf))
      const existing = nestedDirectoryChecks.get(key) ?? hasNestedCategoryDirectory(root, usableLeaf, checkDirectory)
      nestedDirectoryChecks.set(key, existing)
      blockPresetRoot = await existing
    }
  }
  if (!modelGrouping && !concrete && !blockPresetRoot && !genericReport) return

  for (const parent of new Set([concrete, fallback])) {
    if (!parent) continue
    const inferred = parent === concrete ? topicSource : undefined
    const confirmed = usableLeaf !== null && isConcreteTopic(parent) &&
      confirmedLeaves(db, taskId, root, parent, cache).has(usableLeaf.toLowerCase())
    const targetDir = await chooseCategoryDirectory(root, parent, usableLeaf,
      topic === OTHER_TOPIC && parent === fallback && !blockPresetRoot, checkDirectory)
    if (!targetDir) continue
    const placedLeaf = targetDir !== join(root, parent)
    if ((!modelGrouping && !explicit || inferred && inferred !== 'mapped') && !placedLeaf && !genericReport) continue
    return {
      targetDir, topic: parent, leaf: placedLeaf ? usableLeaf : null,
      broadLeaf, reusedLeaf: confirmed && placedLeaf, topicSource: inferred,
      fallback: inferred ? undefined : confirmed ? 'history' : parent === topic ? undefined : 'default',
    }
  }
}
