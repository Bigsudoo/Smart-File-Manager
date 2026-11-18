/**
 * 保护策略：硬保护目录、代码项目根、文件类型判定。
 *
 * 依据 docs/adr/003 §4。当前实现运行在 Node 进程中，没有 Windows 句柄能力，
 * 因此这里是 ADR-003 的 **降级实现**（字符串规范化 + 环境变量清单）；
 * 句柄级校验（GetFinalPathNameByHandleW）在 native 插件落地后接入，
 * 见 docs/adr/003 §5 与 docs/adr/002 §9.5。
 */

import { existsSync, readdirSync } from 'node:fs'
import { join, parse, resolve } from 'node:path'
import type { FileType } from './types.ts'

/** 判定所需的系统环境变量；缺任何一项即 fail-closed（ADR-003 D-5）。 */
const REQUIRED_ENV = ['SystemRoot', 'ProgramFiles', 'ProgramData', 'USERPROFILE'] as const

export interface ProtectedPolicy {
  /** 规范化后的递归硬保护根目录：自身及所有子目录都不可整理。 */
  roots: string[]
  /**
   * 规范化后的“仅自身”保护目录（ADR-003 P-09：用户主目录根本身）。
   * 这些路径本身不可整理，但它们的子目录允许显式授权——否则桌面/文档/下载全都用不了。
   */
  exactRoots: string[]
  /** 缺失的环境变量名；非空表示保护清单不完整。 */
  missingEnv: string[]
  /** true 表示必须拒绝所有写操作（fail-closed）。 */
  failClosed: boolean
}

function fold(path: string): string {
  return resolve(path).replace(/[\\/]+$/, '').toLowerCase()
}

export interface BuildPolicyOptions {
  env?: NodeJS.ProcessEnv
  /** 是否枚举所有卷根作为保护项；测试中可关闭。 */
  includeDriveRoots?: boolean
  /** 注入式卷根枚举，默认探测 A:\ 到 Z:\。 */
  listDriveRoots?: () => string[]
}

function defaultDriveRoots(): string[] {
  const roots: string[] = []
  for (let code = 65; code <= 90; code += 1) {
    const root = `${String.fromCharCode(code)}:\\`
    try {
      if (existsSync(root)) roots.push(root)
    } catch {
      // 某些盘符会抛 EPERM，忽略即可；缺失的盘符本就不存在。
    }
  }
  return roots
}

/** 构建硬保护策略。缺失环境变量时 roots 仍尽量完整，但 failClosed=true。 */
export function buildProtectedPolicy(options: BuildPolicyOptions = {}): ProtectedPolicy {
  const env = options.env ?? process.env
  const missingEnv: string[] = []
  for (const key of REQUIRED_ENV) {
    if (!env[key] || env[key]!.trim() === '') missingEnv.push(key)
  }

  const candidates: string[] = []
  const exactCandidates: string[] = []
  const systemRoot = env.SystemRoot
  const programFiles = env.ProgramFiles
  const programFilesX86 = env['ProgramFiles(x86)']
  const programData = env.ProgramData
  const userProfile = env.USERPROFILE

  if (systemRoot) candidates.push(systemRoot)
  if (programFiles) candidates.push(programFiles)
  if (programFilesX86) candidates.push(programFilesX86)
  if (programData) candidates.push(programData)
  if (userProfile) {
    candidates.push(join(userProfile, 'AppData'))
    // P-09：只保护用户主目录根本身；子目录（桌面、文档、下载）必须允许显式授权。
    exactCandidates.push(userProfile)
  }
  if (options.includeDriveRoots !== false) {
    // P-05：卷根本身不可授权（批量误操作风险最高），但卷内子目录允许授权——
    // 否则 D:\下载 这类目标目录全都被误伤（见 ADR-003 PT-11）。
    exactCandidates.push(...(options.listDriveRoots ?? defaultDriveRoots)())
  }

  return {
    roots: dedupe(candidates.map(fold)),
    exactRoots: dedupe(exactCandidates.map(fold)),
    missingEnv,
    failClosed: missingEnv.length > 0,
  }
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

/** 路径是否落在任一保护范围内（递归根含子目录；exactRoots 只匹配自身）。 */
export function isHardProtected(absPath: string, policy: ProtectedPolicy): boolean {
  if (policy.failClosed) return true
  const target = fold(absPath)
  const exact = (policy.exactRoots ?? []).some((root) => target === root)
  if (exact) return true
  return policy.roots.some((root) => target === root || target.startsWith(`${root}\\`))
}

/** 代码/项目目录标记，见 ADR-003 §4.2。 */
const PROJECT_MARKERS = ['.git', '.hg', '.svn'] as const
const IDE_MARKERS = ['.idea', '.vscode'] as const
const BUILDER_FILES = ['package.json', 'pom.xml', '*.sln'] as const

export interface ProjectDetection {
  isProjectRoot: boolean
  /** 命中的目录绝对路径。 */
  root: string | null
  /** 命中依据，用于界面说明。 */
  marker: string | null
}

export interface DetectProjectOptions {
  /** 向上回溯的最大层数，默认 3（ADR-003 §4.2）。 */
  maxDepth?: number
  /** 上溯边界：到达该目录后不再继续向上，避免把授权根本身判成项目。 */
  stopAt?: string
}

/**
 * 从目录向上最多回溯 3 层判定项目根（ADR-003 §4.2）。
 * 超过 3 层不再上溯，避免把任意深层目录误判为项目；
 * 授权扫描时传入 stopAt，保证不会因为授权根的**上级**是仓库而整体跳过。
 */
export function detectProjectRoot(dir: string, options: DetectProjectOptions = {}): ProjectDetection {
  const maxDepth = options.maxDepth ?? 3
  const stopAt = options.stopAt ? fold(options.stopAt) : null
  let current = resolve(dir)
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    const marker = findMarker(current)
    if (marker) return { isProjectRoot: true, root: current, marker }
    const parent = parse(current).dir
    if (parent === current) break
    if (stopAt !== null && fold(current) === stopAt) break
    current = parent
  }
  return { isProjectRoot: false, root: null, marker: null }
}

function findMarker(dir: string): string | null {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  const lowered = entries.map((entry) => entry.toLowerCase())
  for (const marker of PROJECT_MARKERS) {
    if (lowered.includes(marker)) return marker
  }
  for (const marker of IDE_MARKERS) {
    if (lowered.includes(marker)) return marker
  }
  for (const builder of BUILDER_FILES) {
    if (lowered.includes(builder)) return builder
  }
  return null
}

const DOCUMENT_EXT = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'md', 'txt', 'rtf', 'csv'])
const ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'])
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic'])
const VIDEO_EXT = new Set(['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm'])

/** 由扩展名判定文件类型（FR-05 的 includeTypes 过滤依赖它）。 */
export function classifyFileType(fileName: string): FileType {
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : ''
  if (DOCUMENT_EXT.has(ext)) return 'document'
  if (ARCHIVE_EXT.has(ext)) return 'archive'
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  return 'other'
}
