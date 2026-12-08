import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { CategoryPlacement } from './category-placement.ts'
import { canonicalLeaf } from './category-topics.ts'
import { UNCLASSIFIED_GROUP, type Classification } from './classify.ts'
import type { Database } from './db.ts'
import { composeEvidence, type EvidenceInput } from './proposal-evidence.ts'

type EvidencePart = Pick<EvidenceInput, 'source' | 'leaf'>

export interface ProposalObservation {
  parts: EvidencePart[]
  modelReason?: string
}

interface StoredProposal {
  id: string
  path: string
  snippet: string
  keywords: string
  topic: string | null
  status: string
}

const context = new AsyncLocalStorage<ProposalEvidenceLog>()

function logCell(value: string): string {
  return value.replace(/\s+/gu, ' ').trim().replaceAll('|', '｜')
}

class ProposalEvidenceLog {
  readonly modelReasons = new WeakMap<Classification, string>()
  readonly proposals = new Map<string, ProposalObservation | undefined>()

  forPlacement(input: {
    candidate: Classification; leaf: string; fromModel: boolean; broad: boolean; unplaced: boolean; placement?: CategoryPlacement
  }): ProposalObservation {
    const { candidate, leaf, fromModel, broad, unplaced, placement } = input
    const intendedLeaf = canonicalLeaf(candidate.subdir)
    const parts: EvidencePart[] = []
    if (fromModel) parts.push({ source: 'model', leaf: intendedLeaf })
    else if (!broad && !unplaced && leaf !== UNCLASSIFIED_GROUP) parts.push({ source: 'rule', leaf })

    if (unplaced) parts.push({ source: 'unplaced', leaf })
    else if (broad) parts.push({ source: 'broad', leaf: intendedLeaf })
    else if (placement?.topicSource === 'user') parts.push({ source: 'user', leaf })
    else if (placement?.topicSource === 'mapped') parts.push({ source: 'mapped', leaf })
    else if (placement?.topicSource === 'dominant' || placement?.fallback === 'history') parts.push({ source: 'history', leaf })
    else if (placement?.topicSource === 'batch') parts.push({ source: 'batch', leaf })
    else if (placement?.fallback === 'default' || leaf === UNCLASSIFIED_GROUP) parts.push({ source: 'fallback', leaf })

    return { parts, modelReason: this.modelReasons.get(candidate) }
  }

  async flush(db: Database, taskId: string, path: string): Promise<void> {
    if (!this.proposals.size) return
    const rows = db.prepare(`
      SELECT p.id, f.abs_path AS path, p.snippet, p.keywords, p.topic, p.status
      FROM proposals p JOIN files f ON f.id = p.file_id WHERE p.task_id = ? ORDER BY p.rowid
    `).iterate(taskId) as Iterable<StoredProposal>
    const lines: string[] = []
    for (const { id, path: file, snippet, keywords, topic, status } of rows) {
      if (!this.proposals.has(id)) continue
      const metadata = this.proposals.get(id)
      const matchedKeywords = JSON.parse(keywords) as string[]
      const parts: EvidencePart[] = metadata?.parts.length ? metadata.parts : [
        { source: status === 'excluded' ? 'unplaced' : 'fallback', leaf: '' },
      ]
      const evidence = parts.map((part) => composeEvidence({ ...part, snippet, matchedKeywords, topic }).text).join('；')
      lines.push([basename(file), metadata?.modelReason ?? '', evidence].map(logCell).join(' | '))
    }
    if (lines.length) await appendFile(path, `${lines.join('\n')}\n`, 'utf8')
  }
}

export function proposalEvidenceLog(): ProposalEvidenceLog | undefined {
  return context.getStore()
}

export function runWithProposalEvidence(db: Database, taskId: string, run: () => Promise<void>): Promise<void> {
  const path = process.env.FOLIOMIND_EVIDENCE_LOG
  if (!path) return run()
  const log = new ProposalEvidenceLog()
  return context.run(log, run).finally(async () => {
    try {
      await log.flush(db, taskId, path)
    } catch (error) {
      console.warn(`[proposal-evidence] ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
