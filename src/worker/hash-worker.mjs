/**
 * 哈希 worker：把 CPU/IO 密集的 sha256 计算移出主线程（NFR-P-10）。
 *
 * 协议：主线程发 `{ id, path }` 或 `{ id, paths }`；worker 回
 * `{ id, hash }` / `{ id, results }` / `{ id, error }`。
 * 只做计算、不写文件、不碰数据库。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { parentPort } from 'node:worker_threads'

const ALGO = 'sha256'

function hashFile(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash(ALGO)
    const stream = createReadStream(path)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(`${ALGO}:${hash.digest('hex')}`))
    stream.on('error', reject)
  })
}

parentPort.on('message', (message) => {
  const { id, path, paths } = message ?? {}
  const done = (payload) => parentPort.postMessage({ id, ...payload })
  if (!id) return
  if (Array.isArray(paths)) {
    Promise.all(
      paths.map(async (item) => {
        try {
          return { path: item, hash: await hashFile(item) }
        } catch (error) {
          return { path: item, error: error instanceof Error ? error.message : String(error) }
        }
      }),
    )
      .then((results) => done({ results }))
      .catch((error) => done({ error: error instanceof Error ? error.message : String(error) }))
    return
  }
  if (typeof path === 'string') {
    hashFile(path)
      .then((hash) => done({ hash }))
      .catch((error) => done({ error: error instanceof Error ? error.message : String(error) }))
  }
})
