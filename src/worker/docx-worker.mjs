import { parentPort, workerData } from 'node:worker_threads'
import { sampleDocx } from '../shared/docx-sample.mjs'

const { text, note } = await sampleDocx(workerData.path, 400)
parentPort.postMessage({ snippet: text, note })
