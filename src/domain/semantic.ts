import { Worker } from 'node:worker_threads'

export interface SemanticDocument {
  text: string
  kind: string
}

export interface SemanticExample extends SemanticDocument {
  category: string
}

export interface SemanticPlan {
  matches: Array<{ index: number; category: string }>
  groups: number[][]
}

/** 按已安装模型选择，运行时不下载模型。 */
export function pickEmbeddingModel(models: string[]): string | undefined {
  const families = ['qwen3-embedding', 'bge-m3', 'embeddinggemma', 'nomic-embed-text']
  for (const family of families) {
    const installed = models.find((model) => {
      const basename = model.toLowerCase().split('/').pop() ?? ''
      return (basename === family || basename.startsWith(`${family}:`)) && !/cloud/i.test(basename)
    })
    if (installed) return installed
  }
  return undefined
}

/** 在 worker 中计算近邻。失败时调用方继续逐份分类。 */
export function planSemanticClassification(
  documents: SemanticDocument[], examples: SemanticExample[], vectors: number[][],
): Promise<SemanticPlan> {
  const empty: SemanticPlan = { matches: [], groups: [] }
  return new Promise<SemanticPlan>((resolve) => {
    const worker = new Worker(new URL('../worker/semantic-worker.mjs', import.meta.url), {
      workerData: {
        kinds: documents.map((item) => item.kind),
        examples: examples.map(({ kind, category }) => ({ kind, category })),
        vectors,
      },
      execArgv: [],
    })
    const finish = (plan: SemanticPlan) => {
      clearTimeout(timer)
      resolve(plan)
    }
    const timer = setTimeout(() => {
      finish(empty)
      void worker.terminate()
    }, 15_000)
    worker.once('message', finish)
    worker.once('error', () => finish(empty))
    worker.once('exit', () => finish(empty))
  }).catch(() => empty)
}
