/** FR-17：只清除 userData 中本应用创建的日志。 */

import { lstat, realpath, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const APP_LOG_NAMES = ['startup.log', 'scan-timing.log'] as const

export interface ApplicationLogClearResult {
  removed: string[]
  failed: string[]
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

export async function clearApplicationLogs(userDataDir: string): Promise<ApplicationLogClearResult> {
  const configuredRoot = resolve(userDataDir)
  const result: ApplicationLogClearResult = { removed: [], failed: [] }
  let root: string
  try {
    // 拒绝 userData 本身是目录联接；其父路径可能有系统提供的用户资料目录别名。
    if (!(await lstat(configuredRoot)).isDirectory()) {
      return { removed: [], failed: [...APP_LOG_NAMES] }
    }
    root = await realpath(configuredRoot)
  } catch (error) {
    if (!isMissing(error)) result.failed.push(...APP_LOG_NAMES)
    return result
  }

  for (const name of APP_LOG_NAMES) {
    const path = join(root, name)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) {
        result.failed.push(name)
        continue
      }
      await unlink(path)
      result.removed.push(name)
    } catch (error) {
      if (!isMissing(error)) result.failed.push(name)
    }
  }
  return result
}
