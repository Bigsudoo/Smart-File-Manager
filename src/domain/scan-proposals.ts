import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { pickScopeRoot } from './category-roots.ts'
import { OTHER_TOPIC } from './category-topics.ts'
import { typeFallbackLeaf } from './classify.ts'
import type { Database } from './db.ts'
import { isDomainError, type DomainError } from './errors.ts'
import { foldPath } from './paths.ts'
import type { ScanControl } from './scan.ts'
import type { ConfidenceTier, ScannedFile } from './types.ts'

interface ScanProposal {
  targetPath: string
  keywords: string[]
  snippet: string
  confidenceTier: ConfidenceTier
  status: 'pending' | 'excluded'
  reason: string
  topic: string | null
}

/** FR-06：按扩展名落位的文件不进入后续用途分类，目标仍通过 BR-04/05/06 校验。 */
export async function planTypeFallbacks(
  files: ScannedFile[],
  scopes: readonly string[],
  control: ScanControl,
  checkDirectory: (path: string) => Promise<void>,
): Promise<{ semanticFiles: ScannedFile[]; typeFallbacks: Map<string, ScanProposal> }> {
  const semanticFiles: ScannedFile[] = []
  const typeFallbacks = new Map<string, ScanProposal>()
  const checked = new Map<string, Promise<DomainError | null>>()
  for (const [index, file] of files.entries()) {
    if (index % 500 === 0) await control.checkpoint()
    const leaf = typeFallbackLeaf(file)
    if (!leaf) {
      semanticFiles.push(file)
      continue
    }
    const finalDir = join(pickScopeRoot(file.absPath, scopes), OTHER_TOPIC, leaf)
    const key = foldPath(finalDir)
    let check = checked.get(key)
    if (!check) {
      check = checkDirectory(finalDir).then(() => null, (error: unknown) => {
        if (!isDomainError(error)) throw error
        return error
      })
      checked.set(key, check)
    }
    const blocked = await check
    const reason = `按文件类型归档（${leaf}），未依据内容判断`
    typeFallbacks.set(file.absPath, {
      targetPath: blocked ? file.absPath : join(finalDir, basename(file.absPath)),
      topic: OTHER_TOPIC,
      keywords: [],
      snippet: '',
      confidenceTier: 'medium',
      status: blocked ? 'excluded' : 'pending',
      reason: blocked ? `${reason}；类型目录校验失败（${blocked.code}）：${blocked.message}，已排除并保留原位` : reason,
    })
  }
  return { semanticFiles, typeFallbacks }
}

export function prepareScanRecords(db: Database, taskId: string) {
  const insertFile = db.prepare(
    `INSERT INTO files (id, task_id, abs_path, rel_path, size, mtime_ms, content_hash, file_type, parse_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const insertProposal = db.prepare(
    `INSERT INTO proposals
     (id, task_id, file_id, action, target_path, keywords, snippet, confidence_tier, status, reason, topic, conflict_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  return {
    writeFile(file: ScannedFile): string {
      const fileId = randomUUID()
      insertFile.run(fileId, taskId, file.absPath, file.relPath, file.size, Math.round(file.mtimeMs), null, file.fileType, 'parsed')
      return fileId
    },
    writeProposal(fileId: string, proposal: ScanProposal): void {
      insertProposal.run(randomUUID(), taskId, fileId, 'move', proposal.targetPath, JSON.stringify(proposal.keywords),
        proposal.snippet, proposal.confidenceTier, proposal.status, proposal.reason, proposal.topic, null)
    },
  }
}
