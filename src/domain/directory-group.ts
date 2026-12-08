import { dirname, relative } from 'node:path'
import { pickScopeRoot } from './category-roots.ts'
import { canonicalLeaf } from './category-topics.ts'
import { analyzeRuleMatches, UNCLASSIFIED_GROUP, type Classification } from './classify.ts'
import { foldPath, isWithin } from './paths.ts'
import type { ScanControl } from './scan.ts'
import { scanTiming } from './scan-timing.ts'
import type { ScannedFile } from './types.ts'

export interface DirectoryGroupInput {
  root: string
  dir: string
  files: Array<{ file: ScannedFile; snippet: string; snippetNote: string | null }>
  threshold?: number
}

export function planDirectoryGroups({
  root, dir, files, threshold = 6,
}: DirectoryGroupInput): Array<{ root: string; dir: string; members: number[]; representatives: number[] }> {
  if (files.length < threshold || !isWithin(dir, root)) return []

  const types = new Map<ScannedFile['fileType'], number>()
  const dirKey = foldPath(dir)
  for (const { file } of files) {
    if (foldPath(dirname(file.absPath)) !== dirKey) return []
    types.set(file.fileType, (types.get(file.fileType) ?? 0) + 1)
  }
  // 格式占比只用于排除。通过该门槛的目录仍需要代表一致与逐文件验收。
  if (Math.max(...types.values()) * 5 < files.length * 4) return []

  const candidates = new Set<string>()
  for (const { file, snippet, snippetNote } of files) {
    for (const leaf of analyzeRuleMatches(file, snippet, snippetNote).matchedSubdirs) {
      candidates.add(canonicalLeaf(leaf))
    }
    if (candidates.size > 1) return []
  }
  const members = files.map((_, index) => index)
  const withText = members.filter((index) => files[index]!.snippet.trim().length >= 40)
  if (withText.length < 2) return []
  withText.sort((left, right) => {
    const a = files[left]!.file.absPath
    const b = files[right]!.file.absPath
    return a < b ? -1 : a > b ? 1 : 0
  })
  return [{ root, dir, members, representatives: [withText[0]!, withText[Math.floor(withText.length / 2)]!] }]
}

type PendingFile = DirectoryGroupInput['files'][number]
type Accept = (file: ScannedFile, classification: Classification) => Promise<Classification | null>

/** 目录和向量分组共用一致判据。每个成员沿用自己的片段及验收契约。 */
export async function reuseRepresentatives<T extends PendingFile>(
  representatives: readonly T[], members: readonly T[], result: Map<string, Classification>,
  accept: Accept, source: '目录' | '语义',
) {
  const [one, two] = representatives.map(({ file }) => result.get(file.absPath))
  const agreement = one && two && one.subdir === two.subdir && one.subdir !== UNCLASSIFIED_GROUP &&
    one.confidenceTier !== 'low' && two.confidenceTier !== 'low'
  const remaining: T[] = []
  for (const entry of members) {
    const accepted = agreement && await accept(entry.file, {
      subdir: one.subdir, topic: one.subdir, keywords: [],
      snippet: entry.snippet, confidenceTier: 'medium',
      reason: `本地${source}分组，两份代表文件分类一致，请复核`,
    })
    if (!accepted) remaining.push(entry)
  }
  return {
    remaining,
    reused: members.length - remaining.length,
    disagreed: one !== undefined && two !== undefined && one.subdir !== two.subdir,
    agreed: Boolean(agreement),
  }
}

export async function classifyDirectoryGroups<T extends PendingFile>({
  pending, scopes, result, accept, runBatches, control, threshold = 6,
}: {
  pending: T[]
  scopes: string[]
  result: Map<string, Classification>
  accept: Accept
  runBatches: (entries: T[]) => Promise<void>
  control?: ScanControl
  threshold?: number
}) {
  const byDirectory = new Map<string, { root: string; dir: string; files: T[] }>()
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const { file } of pending) {
    const key = foldPath(file.absPath)
    if (seen.has(key)) duplicates.add(key)
    seen.add(key)
  }
  for (const [index, entry] of pending.entries()) {
    if (index % 500 === 0) await control?.checkpoint()
    const { file } = entry
    // 重叠的授权根可能枚举同一个物理路径。保留其原分类流程，避免把两份记录当成不同代表。
    if (duplicates.has(foldPath(file.absPath))) continue
    const root = scopes.find((scope) => relative(scope, file.absPath) === file.relPath) ??
      pickScopeRoot(file.absPath, scopes)
    const dir = dirname(file.absPath)
    const key = JSON.stringify([foldPath(root), foldPath(dir)])
    const group = byDirectory.get(key) ?? { root, dir, files: [] }
    group.files.push(entry)
    byDirectory.set(key, group)
  }

  const groups = []
  const grouped = new Set<T>()
  for (const input of byDirectory.values()) {
    if (input.files.length < threshold) continue
    await control?.checkpoint()
    for (const { root, dir, members, representatives } of planDirectoryGroups({ ...input, threshold })) {
      const entries = members.map((index) => input.files[index]!)
      const reps = representatives.map((index) => input.files[index]!)
      for (const entry of entries) grouped.add(entry)
      groups.push({ root, dir, representatives: reps, members: entries.filter((entry) => !reps.includes(entry)) })
    }
  }

  const ungrouped = pending.filter((entry) => !grouped.has(entry))
  const remaining: T[] = []
  let reused = 0
  const observations = []
  if (groups.length) await runBatches(groups.flatMap(({ representatives }) => representatives))
  for (const group of groups) {
    await control?.checkpoint()
    const outcome = await reuseRepresentatives(group.representatives, group.members, result, accept, '目录')
    for (const entry of outcome.remaining) remaining.push(entry)
    reused += outcome.reused
    observations.push({
      dir: relative(group.root, group.dir) || '.',
      members: group.members.length + group.representatives.length,
      reused: outcome.reused,
      disagreementFallback: outcome.disagreed ? outcome.remaining.length : 0,
      unavailableFallback: !outcome.agreed && !outcome.disagreed ? outcome.remaining.length : 0,
      rejectedFallback: outcome.agreed ? outcome.remaining.length : 0,
    })
  }
  scanTiming()?.recordDirectoryGroups(observations)
  return { ungrouped, remaining, reused }
}
