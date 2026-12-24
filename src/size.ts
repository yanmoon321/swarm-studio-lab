import type { Brief } from './brief.js'
import type { Config } from './schema.js'

// These are planning thresholds, not limits on parallelism or on deliverable size.
export const thresholds = { maxCriteria: 8, maxFiles: 10 }
export function taskSizePolicy({ maxCriteria, maxFiles }: Config['guards']) {
  const mode = (value: number | null | undefined) =>
    value === undefined ? 'advisory' : value === null ? 'off' : 'required'
  return { maxCriteria: mode(maxCriteria), maxFiles: mode(maxFiles) }
}
export function checkSize(task: Brief, c: Config, refs: Brief[] = []) {
  const { maxCriteria = thresholds.maxCriteria, maxFiles = thresholds.maxFiles } = c.guards
  if (!maxCriteria && !maxFiles) return
  const { decision } = task
  if (decision && !/^(?:<.*>|待填.*|略|无|todo|n\/a|已拆分)$/i.test(decision)) return
  const ids = new Set<string>(),
    files = new Set<string>()
  for (const b of [task, ...refs]) {
    for (const token of b.mentions) ids.add(token)
    for (const p of b.files) files.add(p)
  }
  const overCriteria = ids.size >= (maxCriteria ?? Infinity)
  const overFiles = files.size >= (maxFiles ?? Infinity)
  if (!overCriteria && !overFiles) return
  const summary = '请复核分工（' + ids.size + ' 个验收编号、' + files.size + ' 个范围条目）。'
  const policy = taskSizePolicy(c.guards)
  if ((overCriteria && policy.maxCriteria === 'required') || (overFiles && policy.maxFiles === 'required'))
    throw Error(summary + '已达到显式阈值，请在任务书写「拆分：分工与依赖」或「不可拆分：具体理由」。')
  return summary + '如有独立交付物可拆分，当前任务可继续。'
}
