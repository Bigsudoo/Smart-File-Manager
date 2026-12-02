import { parentPort, workerData } from 'node:worker_threads'

const { kinds, examples, vectors } = workerData
const dimension = vectors[0]?.length
const normalized = vectors.map((vector) => {
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
  if (vector.length !== dimension || !Number.isFinite(magnitude) || magnitude === 0) return null
  return Float32Array.from(vector, (value) => value / magnitude)
})

function similarity(first, second) {
  if (!first || !second) return -1
  let score = 0
  for (let i = 0; i < dimension; i += 1) score += first[i] * second[i]
  return score
}

const matches = []
const groupsByKind = new Map()
for (let index = 0; index < kinds.length; index += 1) {
  if (!normalized[index]) continue
  const kind = kinds[index]
  const bestByCategory = new Map()
  for (const [sampleIndex, sample] of examples.entries()) {
    if (sample.kind !== kind) continue
    const score = similarity(normalized[index], normalized[kinds.length + sampleIndex])
    bestByCategory.set(sample.category, Math.max(score, bestByCategory.get(sample.category) ?? -1))
  }
  const [best, runnerUp] = [...bestByCategory].sort((a, b) => b[1] - a[1])
  if (best && (runnerUp ? best[1] >= 0.97 && best[1] - runnerUp[1] >= 0.035 : best[1] >= 0.985)) {
    matches.push({ index, category: best[0] })
    continue
  }

  const groups = groupsByKind.get(kind) ?? []
  let closest = null
  let strongest = 0.96
  for (const group of groups.slice(-64)) {
    const score = similarity(normalized[index], normalized[group[0]])
    const alternateScore = group.length > 1 ? similarity(normalized[index], normalized[group[1]]) : score
    const agreement = Math.min(score, alternateScore)
    if (agreement >= strongest) {
      closest = group
      strongest = agreement
    }
  }
  if (closest) closest.push(index)
  else groups.push([index])
  groupsByKind.set(kind, groups)
}

const groups = [...groupsByKind.values()].flat().filter((group) => group.length >= 4)
parentPort.postMessage({ matches, groups })
