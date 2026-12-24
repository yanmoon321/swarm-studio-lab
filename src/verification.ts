import type { Config } from './schema.js'
import type { Job } from './jobs.js'

type Preferences = Config['preferences']

// A withdrawn review can be replaced until the coordinator completes the delivery.
export function verifyReviews(j: Job, p: Preferences, history: Job[]) {
  const checks = history.filter(
    (x) =>
      x.parent === j.id &&
      x.root === j.root &&
      x.status === 'done' &&
      x.snapshot === j.snapshot &&
      x.readOnly,
  )
  const cross = !j.readOnly && p.crossReview.includes(j.role)
  const final = !j.readOnly && p.independentReview.includes(j.role)
  if (
    (j.requireReview || cross) &&
    !checks.some((x) => x.role === 'review' && (!cross || x.provider !== j.provider))
  )
    throw Error(cross ? '请先关联其他平台的 review 并复查通过' : '请先完成关联的 review 复查')
  if (final && !checks.some((x) => x.role === 'final')) throw Error('请先关联独立 final 并复查通过')
}

export function verifyProof(j: Job, p: Preferences, proof: string) {
  if (j.owns?.length && !proof) throw Error('请附上负责路径的复验证据')
  if (p.strictEvidence || j.parent) {
    const items = proof.split(/[\n;；]/).map((x) => x.trim())
    if (
      !proof ||
      !j.criteria?.length ||
      j.criteria.some((k) => !items.some((v) => v.startsWith(k + ':') && v.slice(k.length + 1).trim()))
    )
      throw Error('请提供每个原始验收编号和证据，例如 "A1:命令及结果; A2:验证记录"')
  }
}
