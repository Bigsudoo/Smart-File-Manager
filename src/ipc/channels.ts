/**
 * IPC 通道映射。
 *
 * 依据 ADR-001 决策四：通道名 = `api/oas.yaml` 的路径（去掉前导斜杠），
 * 路径参数保留原名。适配层只做传输转换，不承载业务逻辑。
 */

/** OAS 路径模板，operationId 与路径一一对应。 */
export const OAS_PATHS = {
  createTask: '/v1/tasks',
  listTasks: '/v1/tasks',
  getTask: '/v1/tasks/{taskId}',
  startScan: '/v1/tasks/{taskId}/scan',
  getScanProgress: '/v1/tasks/{taskId}/scan',
  cancelScan: '/v1/tasks/{taskId}/scan/cancel',
  pauseScan: '/v1/tasks/{taskId}/scan/pause',
  resumeScan: '/v1/tasks/{taskId}/scan/resume',
  listProposals: '/v1/tasks/{taskId}/proposals',
  patchProposals: '/v1/tasks/{taskId}/proposals',
  listConflicts: '/v1/tasks/{taskId}/conflicts',
  resolveConflict: '/v1/tasks/{taskId}/conflicts/{conflictId}',
  resolveConflictGroup: '/v1/tasks/{taskId}/conflict-groups/resolve',
  startExecution: '/v1/tasks/{taskId}/executions',
  listExecutions: '/v1/tasks/{taskId}/executions',
  retryExecution: '/v1/tasks/{taskId}/executions/{executionId}/retry',
  getExecution: '/v1/tasks/{taskId}/executions/{executionId}',
  detectDuplicates: '/v1/tasks/{taskId}/duplicates',
  listJournal: '/v1/tasks/{taskId}/journal',
  exportChangeList: '/v1/tasks/{taskId}/exports',
  startRevert: '/v1/tasks/{taskId}/reverts',
  getRevert: '/v1/tasks/{taskId}/reverts/{revertId}',
  search: '/v1/search',
  openSearchFile: '/v1/search/open',
  revealSearchFile: '/v1/search/reveal',
  listRecoveryReview: '/v1/recovery',
  resolveRecoveryReview: '/v1/recovery/{executionItemId}',
  clearApplicationData: '/v1/settings/application-data',
  getSettings: '/v1/settings',
  patchSettings: '/v1/settings',
  getModelConfig: '/v1/model/config',
  patchModelConfig: '/v1/model/config',
  setModelKey: '/v1/model/key',
  clearModelKey: '/v1/model/key',
  testModel: '/v1/model/test',
  previewModelPayload: '/v1/model/preview',
  discoverLocalModels: '/v1/model/discover',
  listIndexes: '/v1/indexes',
  buildIndex: '/v1/indexes',
  deleteIndex: '/v1/indexes/{indexId}',
  getHealth: '/v1/health',
  pickDirectory: '/v1/system/pick-directory',
  listDirectories: '/v1/system/list-directories',
  revealPath: '/v1/system/reveal',
  notifyUser: '/v1/system/notify',
} as const

export type OperationId = keyof typeof OAS_PATHS

/** 由 operationId 生成 IPC 通道名（去掉前导斜杠，保留路径参数占位符）。 */
export function channelTemplate(operationId: OperationId): string {
  return OAS_PATHS[operationId].replace(/^\//, '')
}

/** 填入路径参数并生成最终通道名。缺少参数时抛错，避免拼出半截通道。 */
export function buildChannel(operationId: OperationId, params: Record<string, string> = {}): string {
  const template = channelTemplate(operationId)
  return template.replace(/\{(\w+)\}/g, (_match, key: string) => {
    const value = params[key]
    if (value === undefined || value === '') {
      throw new Error(`通道 ${operationId} 缺少路径参数：${key}`)
    }
    return value
  })
}
