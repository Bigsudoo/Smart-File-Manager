/**
 * Windows 进程完整性级别自检。
 *
 * 背景：部分安全软件（如火绒/Lenovo Anti-Virus）会把未签名程序放进 Low 完整性沙箱，
 * 表现为「能扫描、不能写入目标目录」，错误码 EPERM。软件本身无法提权，但必须在
 * startup.log 留痕并在界面上提示用户以管理员身份运行或加入杀软信任。
 */

import { execFileSync } from 'node:child_process'

export type IntegrityLevel = 'low' | 'medium' | 'high' | 'unknown'

/** 解析 `whoami /groups` 里的强制完整性标签 SID。 */
export function parseIntegrityLevel(output: string): IntegrityLevel {
  if (output.includes('S-1-16-4096')) return 'low'
  if (output.includes('S-1-16-12288')) return 'high'
  if (output.includes('S-1-16-8192')) return 'medium'
  return 'unknown'
}

/** 读取当前进程的完整性级别；非 Windows 或读取失败时返回 unknown。 */
export function detectIntegrityLevel(): IntegrityLevel {
  if (process.platform !== 'win32') return 'unknown'
  try {
    return parseIntegrityLevel(execFileSync('whoami', ['/groups'], { encoding: 'utf8', windowsHide: true }))
  } catch {
    return 'unknown'
  }
}
