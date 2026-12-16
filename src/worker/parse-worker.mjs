/** 正文抽取 worker：把读文件 + docx/pptx 解压解析移出主线程（NFR-P-10）。 */

import { parentPort } from 'node:worker_threads'
import { extractText } from '../shared/text-extract.mjs'

parentPort.on('message', async (message) => {
  const { id, path, withEvidence } = message ?? {}
  if (!id || typeof path !== 'string') return
  try {
    const result = await extractText(path, { maxChars: 400, withEvidence })
    parentPort.postMessage({ id, text: result.text, note: result.note, evidenceText: result.evidenceText })
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
