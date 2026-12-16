import { parentPort, workerData } from 'node:worker_threads'
import { sampleDocx } from '../shared/docx-sample.mjs'

const { text, note, evidenceText } = await sampleDocx(workerData.path, 400, workerData.withEvidence)
parentPort.postMessage({ snippet: text, note, evidenceText })
