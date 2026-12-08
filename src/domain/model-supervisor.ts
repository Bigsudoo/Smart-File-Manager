/** 本机模型调用边界（AGENTS §2.4、ADR-004）。配置与密钥由调用方解析。 */

import { DomainError } from './errors.ts'
import { ModelRequestError, OpenAIClient, type ModelConfig } from './model.ts'
import { ScanAbortError } from './scan.ts'

export type ClassificationClient = Pick<OpenAIClient, 'test' | 'classify' | 'listModels'> &
  Partial<Pick<OpenAIClient, 'embedTexts' | 'groupCategories' | 'analyzeSearch'>>

type ModelResolution =
  | { config: Pick<ModelConfig, 'baseUrl' | 'model'>; apiKey: string }
  | { unavailableReason: string }

/** 在保留领域错误码的同时，让调用方继续按原本的请求失败类型降级。 */
export function modelRequestFailure(error: unknown): ModelRequestError | undefined {
  if (error instanceof ModelRequestError) return error
  if (error instanceof DomainError && error.code === 'E_MODEL_UNAVAILABLE' && error.cause instanceof ModelRequestError) {
    return error.cause
  }
}

export class ModelSupervisor implements ClassificationClient {
  private readonly resolve: () => ModelResolution
  private readonly injected?: ClassificationClient
  readonly embedTexts?: NonNullable<ClassificationClient['embedTexts']>
  readonly groupCategories?: NonNullable<ClassificationClient['groupCategories']>
  readonly analyzeSearch?: NonNullable<ClassificationClient['analyzeSearch']>

  constructor(
    resolve: () => ModelResolution,
    injected?: ClassificationClient,
  ) {
    this.resolve = resolve
    this.injected = injected
    if (!injected || injected.embedTexts) {
      this.embedTexts = (...args) => this.invoke((client) => client.embedTexts!(...args))
    }
    if (!injected || injected.groupCategories) {
      this.groupCategories = (...args) => this.invoke((client) => client.groupCategories!(...args))
    }
    if (!injected || injected.analyzeSearch) {
      this.analyzeSearch = (...args) => this.invoke((client) => client.analyzeSearch!(...args))
    }
  }

  test(...args: Parameters<ClassificationClient['test']>): ReturnType<ClassificationClient['test']> {
    return this.invoke((client) => client.test(...args))
  }

  classify(...args: Parameters<ClassificationClient['classify']>): ReturnType<ClassificationClient['classify']> {
    return this.invoke((client) => client.classify(...args))
  }

  listModels(...args: Parameters<ClassificationClient['listModels']>): ReturnType<ClassificationClient['listModels']> {
    return this.invoke((client) => client.listModels(...args))
  }

  private async invoke<T>(run: (client: ClassificationClient) => Promise<T>): Promise<T> {
    try {
      const resolution = this.resolve()
      if ('unavailableReason' in resolution) throw new DomainError('E_MODEL_UNAVAILABLE', resolution.unavailableReason)
      const client = this.injected ?? new OpenAIClient({ ...resolution.config, apiKey: resolution.apiKey })
      return await run(client)
    } catch (error) {
      if (error instanceof DomainError || error instanceof ScanAbortError) throw error
      if (error instanceof ModelRequestError && error.kind !== 'network' && error.kind !== 'config') throw error
      const unavailable = new DomainError('E_MODEL_UNAVAILABLE', error instanceof Error ? error.message : String(error))
      unavailable.cause = error
      throw unavailable
    }
  }
}
