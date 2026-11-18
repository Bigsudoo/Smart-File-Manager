/** 通知策略：只有 toast 才弹系统通知（FR-16、incrementalNotify）。 */
export function shouldNotify(mode: string): boolean {
  return mode === 'toast'
}
