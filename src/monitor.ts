import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { locked, text, type Repo } from './workspace.js'
import {
  report,
  reportExcerpt,
  cancelFile,
  readJob,
  put,
  record,
  workerLost,
  active,
  type Job,
  type HealthCheck,
} from './jobs.js'
import { live, snapshot } from './runtime.js'

const intervalMinutes = 20
const interval = intervalMinutes * 60_000
export const attemptLog = (r: Repo, j: Pick<Job, 'id' | 'attempts'>) => path.join(r.state, 'runs', j.id + '.' + j.attempts + '.log')

// A status write, including this check itself, is not evidence that work progressed.
export function lastActivity(r: Repo, j: Job) {
  const log = attemptLog(r, j)
  let last = Math.max(Date.parse(j.start) || 0, Date.parse(j.lastCheck?.lastActivity ?? '') || 0)
  for (const file of [log, log + '.out', report(r, j.id)]) {
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    if (stat?.size) last = Math.max(last, stat.mtimeMs)
  }
  return last
}

// Keep the schedule across retries. A delayed tick takes one fresh sample, never a burst.
export function monitor(r: Repo, j: Job, initial: string, notify: () => void) {
  const started = Date.parse(j.start) || Date.now()
  let previous = initial
  let next = started + interval
  return (now: number) => {
    if (now < next || !j.child) return
    next = started + (Math.floor((now - started) / interval) + 1) * interval
    let workspaceChanged = null
    if (!j.readOnly) {
      try {
        const current = snapshot(r)
        workspaceChanged = current !== previous
        previous = current
      } catch {
        // A file may move during the scan. Leave the comparison unknown.
      }
    }
    const last = workspaceChanged ? now : lastActivity(r, j)
    j.lastCheck = {
      at: new Date(now).toISOString(),
      elapsedMinutes: Math.floor((now - started) / 60_000),
      alive: live(j.child),
      lastActivity: new Date(last).toISOString(),
      idleMinutes: Math.max(0, Math.floor((now - last) / 60_000)),
      workspaceChanged,
      log: attemptLog(r, j),
    }
    notify()
  }
}

export function checkMessage(id: string, check: HealthCheck) {
  const state = !check.alive ? '进程已退出' : check.workspaceChanged ? '工作区有变化' : '进程存活'
  const hint = check.idleMinutes >= intervalMinutes || !check.alive ? '，请结合任务进度核对 ' + check.log : ''
  return (
    '[运行检查] ' +
    id +
    ' 已运行 ' +
    check.elapsedMinutes +
    ' 分钟，' +
    state +
    '，最近活动 ' +
    check.idleMinutes +
    ' 分钟前' +
    hint
  )
}

export async function inspectJob(r: Repo, id: string, output: 'summary' | 'full' = 'summary') {
  const get = (): Job => readJob(record(r, id))
  let j = get()
  let lastCheck = 0
  let shown: string | undefined
  while (j.status === 'running') {
    if (j.lastCheck && j.lastCheck.at !== shown) {
      console.error(checkMessage(id, j.lastCheck))
      shown = j.lastCheck.at
    }
    if (!live(j.pid)) break
    if (Date.now() - lastCheck > 15000) {
      if (!live(j.pid, j.stamp)) break
      lastCheck = Date.now()
    }
    await delay(400)
    j = get()
  }
  j = get()
  // A worker may exit before saving its final receipt. Reconcile a recorded
  // cancellation only once the worker and platform have both stopped.
  if (j.status === 'running' && fs.existsSync(cancelFile(r, id)) && !active(j)) {
    locked(r.state, () => {
      j = get()
      if (j.status === 'running' && !active(j)) {
        j.status = 'cancelled'
        j.error = '任务已取消，进程在写入最终回执前退出，请核对工作区'
        j.end = new Date().toISOString()
        put(r, j)
      }
    })
  }
  if (workerLost(j)) throw Error('后台进程已中断，执行程序仍在运行，请核对现场后再处理')
  if (j.warning) console.warn(j.warning)
  if (!['review', 'done', 'accepted', 'rejected'].includes(j.status))
    throw Error(j.error || '后台进程已中断，请核对工作区后重新派发')
  const filename = report(r, id)
  const raw = text(filename)
  console.log(filename + '\n' + (output === 'full' ? raw : reportExcerpt(raw)))
  return j
}
