import fs from 'node:fs'
import { config } from './config.js'
import { file, json, hasConfig, type Repo } from './workspace.js'
import { latest } from './handoff.js'
import { byStart, displayedStatus, processState, pending, record, report, scanJobs, type Job } from './jobs.js'
import { checkMessage, lastActivity } from './monitor.js'

function reminders(r: Repo, compact: boolean) {
  try {
    if (compact && !hasConfig(r.root)) return {}
    const c = config(r)
    const handoff = fs.statSync(file(r.root, latest(r, c)), { throwIfNoEntry: false })?.mtimeMs
    return { handoff, stall: c.preferences.stallMinutes }
  } catch (error) {
    if (!compact) throw error
    console.warn('无法读取项目设置或交接记录，请单独核对。')
    return {}
  }
}

function elapsed(j: Job) {
  return Math.round(((Date.parse(j.end ?? '') || Date.now()) - (Date.parse(j.start) || Date.now())) / 1000)
}

function describe(r: Repo, j: Job, hints: ReturnType<typeof reminders>, compact: boolean) {
  const state = processState(j)
  const status = displayedStatus(j, state)
  const fields = [j.id, j.role, j.provider, status, compact ? '' : j.root, j.task]
  if (!compact) fields.push('报告', report(r, j.id), '耗时', elapsed(j) + 's')
  for (const note of [j.error, j.reason, j.warning]) {
    if (!note) continue
    const line = note.replace(/\s+/g, ' ')
    fields.push(!compact ? note : line.length > 160 ? line.slice(0, 160) + '…详见 --json' : line)
  }
  if (j.previous) fields.push('返工自', j.previous)
  if (j.parent) fields.push('复查对象', j.parent)
  if (j.requireReview) fields.push('需独立复查')
  const last = status === 'running' || (j.root === r.root && hints.handoff) ? lastActivity(r, j) : 0
  if (status === 'running') {
    const idle = Math.max(0, Math.floor((Date.now() - last) / 60000))
    fields.push('最近活动 ' + idle + ' 分钟前')
    if (hints.stall && idle >= hints.stall) fields.push('可能停滞')
    if (j.lastCheck && !compact) fields.push(checkMessage(j.id, j.lastCheck))
  }
  if (state === 'orphaned') fields.push('执行器已退出，子进程仍在运行，勿重派')
  if (j.binding) fields.push('旧版任务', j.binding.change)
  else if (status === 'review') fields.push('核对报告并复验')
  else if (status !== 'running')
    fields.push(compact ? '核对现场后决定是否重派' : '核对现场后执行 agent-workflow retry ' + j.id)
  if (j.root === r.root && hints.handoff) {
    const receipt = j.status === 'running' ? 0 : fs.statSync(record(r, j.id), { throwIfNoEntry: false })?.mtimeMs
    const updated = Math.max(last, receipt ?? 0)
    if (updated > hints.handoff) fields.push('交接记录可能过期')
  }
  return fields.filter(Boolean).join(' ')
}

function showPending(r: Repo, all: Job[], compact: boolean) {
  const hints = !compact || all.length ? reminders(r, compact) : {}
  if (!all.length) return console.log(compact ? '没有匹配的任务' : '没有在运行或待复查的任务')
  if (!compact) {
    for (const j of all) console.log(describe(r, j, hints, false))
    return
  }
  console.log('报告', report(r, '<编号>'))
  const groups = new Map<string, Job[]>()
  for (const j of all) {
    if (!groups.has(j.root)) groups.set(j.root, [])
    groups.get(j.root)!.push(j)
  }
  for (const [root, jobs] of groups) {
    console.log('工作树', root || '待核对')
    for (const j of jobs) console.log(describe(r, j, hints, true))
  }
}

export function overview(r: Repo, asJson: boolean, args: string[] = [], extra: Record<string, unknown> = {}) {
  const onlyPending = args.includes('--pending')
  const i = args.indexOf('--recent')
  const n = i >= 0 ? Number(args[i + 1]) : 0
  if (i >= 0 && (!Number.isSafeInteger(n) || n < 1)) throw Error('请指定 --recent 正整数')
  const { history, invalidRecords } = scanJobs(r)
  if (!asJson && invalidRecords.length) console.warn('任务记录损坏', ...invalidRecords)
  let all = history.sort(byStart)
  if (onlyPending) all = all.filter(pending)
  if (n) all = all.slice(-n).reverse()
  if (!asJson) {
    if (onlyPending) return showPending(r, all, true)
    if (!n) {
      const open = all.filter(pending)
      console.log('工作树', r.root, '累计派发', all.length, '待处理', open.length, '返工', all.filter((j) => j.previous).length)
      return showPending(r, open, false)
    }
    for (const j of all) console.log(j.id, j.role, displayedStatus(j), j.root, report(r, j.id))
    if (!all.length) console.log('没有匹配的任务')
    return
  }
  console.log(
    json({
      root: r.root,
      ...extra,
      ...(invalidRecords.length ? { invalidRecords } : {}),
      total: all.length,
      redispatches: all.filter((j) => j.previous).length,
      jobs: all.map((j) => {
        const last = lastActivity(r, j)
        const state = processState(j)
        return {
          ...j,
          platform: j.provider,
          binding: j.binding?.change,
          status: displayedStatus(j, state),
          ...(state === 'orphaned' ? { recovery: 'worker-exited-child-running' } : {}),
          report: report(r, j.id),
          elapsedSeconds: elapsed(j),
          lastActivity: new Date(last).toISOString(),
        }
      }),
    }),
  )
}
