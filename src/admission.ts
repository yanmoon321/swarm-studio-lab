import { active, jobs, type Job } from './jobs.js'
import { disjoint, pendingConflict } from './ownership.js'
import { checkReferences, baseline, taskFile } from './policy.js'
import { capture } from './runtime.js'
import { text, type Repo } from './workspace.js'
import type { Config } from './schema.js'

export function slots(r: Repo, c: Config, j: Job, history = jobs(r)) {
  if (!j.readOnly) {
    const pending = pendingConflict(history, j.root, j.owns ?? [])
    if (pending) throw Error('该范围已有待复验的派发任务 ' + pending.id + '。先核对报告，复验或退回。')
  }
  const running = history.filter((x) => x.id !== j.id && active(x))
  if (running.some((x) => x.root === j.root && (!x.readOnly || !j.readOnly)))
    throw Error('该 worktree 已有外部任务')
  if (!j.readOnly && j.owns?.length)
    for (const other of running) if (!other.readOnly && other.owns) disjoint(other.owns, j.owns)
  if (running.filter((x) => x.provider === j.provider).length >= (c.providers[j.provider].limit ?? Infinity))
    throw Error(j.provider + ' 并发已满')
}
export function canReview(r: Repo, parent: Job) {
  return !parent.readOnly && !parent.binding && parent.root === r.root && parent.status === 'review'
}

export function verifyReferences(r: Repo, j: Job, config?: Config) {
  if (!j.readOnly && j.references) checkReferences(r, text(taskFile(r, j.task)), j.references, config)
}

// A full snapshot mismatch can be accounted for only by a contiguous chain of
// successful non-overlapping workers. Never bless an arbitrary change outside owns.
function accountedFor(r: Repo, j: Job, now: string, delivery?: string, receipts?: Job[]) {
  if (!j.delivery || !j.owns?.length || j.readOnly || j.requireReview || j.parent || !j.end || !j.snapshot)
    return false
  if (delivery !== j.delivery) return false
  const history = receipts ?? jobs(r)
  if (history.some((x) => x.parent === j.id && ['running', 'review', 'done'].includes(x.status))) return false
  let cursor = j.snapshot
  const later = history
    .filter((x) => x.root === r.root && x.start >= j.end! && !x.readOnly && x.id !== j.id)
    .sort((a, b) => a.start.localeCompare(b.start))
  for (const next of later) {
    if (
      next.initialSnapshot !== cursor ||
      !next.snapshot ||
      !next.delivery ||
      !next.owns?.length ||
      !['review', 'done'].includes(next.status)
    )
      continue
    disjoint(j.owns, next.owns)
    cursor = next.snapshot
    if (cursor === now) return true
  }
  return false
}
export function assertCurrent(r: Repo, j: Job, allowIndependent = false, receipts?: Job[]) {
  if (j.root !== r.root) throw Error('请在原任务 worktree 中执行')
  verifyReferences(r, j)
  if (!j.revision || baseline(r, j.task) !== j.revision)
    throw Error('现场、任务书或分支变化，请重新核对后退回或关闭任务')
  const scope = j.directories ? j : j.owns
  const { full: now, delivery } = capture(r, allowIndependent && j.delivery ? scope : undefined, 'review')
  if (now === j.snapshot) return
  if (!allowIndependent || !accountedFor(r, j, now, delivery, receipts))
    throw Error('现场、任务书或分支变化，请重新核对后退回或关闭任务')
  console.warn('其他独立派发已修改工作区。以主会话本次提供的复验证据为准。')
}
