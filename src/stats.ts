import fs from 'node:fs'
import { scanJobs, type Job } from './jobs.js'
import { attemptLog } from './monitor.js'
import { json, type Repo } from './workspace.js'

function median(values: number[]) {
  if (!values.length) return null
  values.sort((a, b) => a - b)
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2
}
function duration(start: string, end: unknown) {
  const ms = typeof end === 'string' ? Date.parse(end) - Date.parse(start) : NaN
  return ms >= 0 ? ms : null
}

// Follow retry edges, never task filenames. Exclude broken or branching chains from rates.
function chains(history: Job[]) {
  const next = new Map<string, Job | null>()
  for (const j of history) if (j.previous) next.set(j.previous, next.has(j.previous) ? null : j)
  let completed = 0, firstPass = 0, closed = 0, open = 0, rejections = 0, counted = 0
  const cycles: number[] = []
  for (const first of history) {
    if (first.previous) continue
    let last = first, rounds = first.rounds ?? 0, size = 1
    while (last.status === 'superseded') {
      const child = next.get(last.id)
      if (!child || child.root !== first.root || child.task !== first.task || child.role !== first.role ||
          child.readOnly !== first.readOnly || child.parent !== first.parent) break
      last = child
      rounds = Math.max(rounds, child.rounds ?? 0)
      size++
    }
    if (last.status === 'superseded' || next.has(last.id)) continue
    counted += size
    rejections += rounds
    if (last.status === 'done' || last.status === 'accepted') {
      completed++
      if (size === 1 && !rounds) firstPass++
      const elapsed = duration(first.start, last.confirmedAt)
      if (elapsed !== null) cycles.push(elapsed)
    } else if (last.status === 'closed') closed++
    else open++
  }
  return {
    completed, firstPass, firstPassRate: completed ? firstPass / completed : null, closed, open, rejections,
    excludedRecords: history.length - counted, timedChains: cycles.length, medianDeliveryMs: median(cycles),
  }
}

// Never read a report or send log contents to a model. Only the final diagnostic footer is eligible.
function usage(file: string, provider: string) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || !stat.size) return
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(Math.min(stat.size, 4096))
      if (fs.readSync(fd, buf, 0, buf.length, stat.size - buf.length) !== buf.length) return
      const lines = buf.toString().trimEnd().split(/\r?\n/)
      if (stat.size > buf.length) lines.shift()
      const tail = lines.at(-1)
      if (!tail) return
      if (provider === 'codex') {
        if (lines.at(-2) !== 'tokens used' || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(tail)) return
        const tokens = Number(tail.replaceAll(',', ''))
        if (Number.isSafeInteger(tokens)) return { tokens }
        return
      }
      if (!tail.startsWith('{')) return
      const u = JSON.parse(tail)
      if (u.type !== 'agent-workflow.usage') return
      const { inputTokens: input, cachedInputTokens: cached, outputTokens: output, costUsd } = u
      if (![input, output, input + output].every((n) => Number.isSafeInteger(n) && n >= 0)) return
      return {
        tokens: input + output, input, output,
        cached: Number.isSafeInteger(cached) && cached >= 0 && cached <= input ? cached : undefined,
        costUsd: Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : undefined,
      }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // Missing, rotated or malformed diagnostics do not invalidate the job.
    return
  }
}

function group() {
  return { attempts: 0, ok: 0, times: [] as number[], usage: [] as NonNullable<ReturnType<typeof usage>>[] }
}

function totals(g: ReturnType<typeof group>) {
  const sum = (key: 'tokens' | 'input' | 'output' | 'cached' | 'costUsd') => {
    const values = g.usage.flatMap((u) => u[key] == null ? [] : [u[key]])
    return { samples: values.length, sum: values.length ? values.reduce((a, b) => a + b, 0) : null }
  }
  return {
    attempts: g.attempts, ok: g.ok, timed: g.times.length, medianMs: median(g.times),
    totalMs: g.times.length ? g.times.reduce((a, b) => a + b, 0) : null,
    reportedTokens: sum('tokens'), inputTokens: sum('input'), cachedInputTokens: sum('cached'),
    outputTokens: sum('output'), reportedCostUsd: sum('costUsd'),
  }
}

export function summarize(r: Repo) {
  const { history, invalidRecords } = scanJobs(r)
  const all = group()
  const platforms = new Map<string, ReturnType<typeof group>>()
  for (const j of history) {
    const traces = j.attemptHistory ?? []
    all.attempts += Math.max(j.attempts, traces.length)
    for (const [i, t] of traces.entries()) {
      const g = platforms.get(t.provider) ?? group()
      platforms.set(t.provider, g)
      g.attempts++
      const ms = duration(t.start, t.end)
      const u = t.end && traces.length === j.attempts
        ? usage(attemptLog(r, { id: j.id, attempts: i + 1 }), t.provider)
        : undefined
      for (const bucket of [all, g]) {
        if (ms !== null) bucket.times.push(ms)
        if (t.outcome === 'ok') bucket.ok++
        if (u) bucket.usage.push(u)
      }
    }
  }
  return {
    dispatches: history.length, redispatches: history.filter((j) => j.previous).length,
    invalidRecords: invalidRecords.length,
    implementation: chains(history.filter((j) => !j.readOnly && !j.parent)),
    readOnly: chains(history.filter((j) => j.readOnly || j.parent)),
    ...totals(all),
    platforms: Object.fromEntries([...platforms].map(([name, g]) => [name, totals(g)])),
  }
}

export function stats(r: Repo, args: string[]) {
  if (args.length > 1 || (args.length && args[0] !== '--json')) throw Error('用法 agent-workflow stats [--json]')
  const s = summarize(r)
  if (args.length) return console.log(json(s))
  console.log('本仓库外部派发', s.dispatches, '续派', s.redispatches, '执行尝试', s.attempts)
  for (const [label, c] of [['实现', s.implementation], ['只读及审查', s.readOnly]] as const) {
    console.log(label, '完成', c.completed, '首次通过', c.firstPass, '退回', c.rejections,
      '未结', c.open, '关闭', c.closed, '交付中位毫秒', c.medianDeliveryMs ?? '未知', '样本', c.timedChains)
  }
  const skipped = s.implementation.excludedRecords + s.readOnly.excludedRecords
  if (skipped || s.invalidRecords) console.warn('链路不完整的记录', skipped, '损坏记录', s.invalidRecords)
  for (const [name, g] of Object.entries(s.platforms))
    console.log(name, '尝试', g.attempts, '执行成功', g.ok, '中位毫秒', g.medianMs ?? '未知', '样本', g.timed)
  for (const [label, v] of [['报告 token', s.reportedTokens], ['报告费用 USD', s.reportedCostUsd]] as const)
    console.log(label, v.sum ?? '未知', '覆盖', v.samples + '/' + s.attempts)
}
