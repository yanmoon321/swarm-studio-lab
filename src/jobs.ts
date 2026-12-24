import { platformId } from './host-context.js'
import fs from 'node:fs'
import path from 'node:path'
import { toUSVString } from 'node:util'
import { z } from 'zod'
import { json, parse, save, type Repo } from './workspace.js'
import { live, snapshot } from './runtime.js'

const strings = z.array(z.string())
const count = z.int().nonnegative()
const id = z.string().regex(/^[0-9a-f-]{36}$/)
const health = z.object({
  at: z.string(),
  elapsedMinutes: count,
  alive: z.boolean(),
  lastActivity: z.string(),
  idleMinutes: count,
  workspaceChanged: z.boolean().nullable(),
  log: z.string(),
})
export type HealthCheck = z.infer<typeof health>

// Older receipts may omit fields introduced later. Never discard extension data on write.
const attemptSchema = z.object({
  provider: z.string(),
  start: z.string(),
  end: z.string().optional(),
  outcome: z.enum(['running', 'quota', 'capacity', 'ok', 'failed', 'cancelled', 'timeout']),
})
export type Attempt = z.infer<typeof attemptSchema>
const receipt = z.looseObject({
  attemptHistory: z.array(attemptSchema).optional(),
  policyDigest: z.string().optional(),
  recordVersion: z.literal(1).optional(),
  id,
  root: z.string(),
  role: z.string(),
  task: z.string(),
  baseline: z.string(),
  provider: z.string(),
  fallback: z.string().nullable(),
  readOnly: z.boolean(),
  status: z.enum([
    'running',
    'review',
    'done',
    'failed',
    'cancelled',
    'rejected',
    'superseded',
    'accepted',
    'closed',
  ]),
  start: z.string(),
  pid: count,
  attempts: count,
  owns: strings.optional(),
  directories: strings.optional(),
  args: strings.optional(),
  criteria: strings.optional(),
  allocation: z
    .object({ mode: z.enum(['single', 'group']), batch: z.string().optional(), size: count })
    .optional(),
  requireReview: z.boolean().optional(),
  binding: z.looseObject({ change: z.string() }).optional(),
  agyMode: z.string().optional(),
  warning: z.string().optional(),
  lastCheck: health.optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
  stamp: z.string().optional(),
  child: count.optional(),
  childStamp: z.string().optional(),
  parent: id.optional(),
  previous: id.optional(),
  rounds: count.optional(),
  reason: z.string().optional(),
  evidence: z.string().optional(),
  end: z.string().optional(),
  references: z.string().optional(),
  revision: z.string().optional(),
  snapshot: z.string().optional(),
  initialSnapshot: z.string().optional(),
  delivery: z.string().optional(),
  error: z.string().optional(),
})
export type Job = z.infer<typeof receipt>

function decode(value: unknown): Job {
  const legacy = typeof value === 'object' && value !== null && !('recordVersion' in value)
  const data = legacy
    ? {
        role: '',
        task: '',
        baseline: '',
        provider: '',
        fallback: null,
        readOnly: false,
        start: '',
        attempts: 0,
        pid: 0,
        root: '',
        ...value,
      }
    : value
  const j = receipt.parse(data)
  if (j.status === 'running' && (!j.root || !j.pid) && (!legacy || j.pid || j.child))
    throw Error('缺少进程身份')
  if (!legacy && ['review', 'done', 'accepted'].includes(j.status) && (!j.snapshot || !j.revision))
    throw Error('缺少复验基线')
  j.provider = platformId(j.provider)
  if (j.fallback) j.fallback = platformId(j.fallback)
  return j
}

export function readJob(f: string): Job {
  try {
    const job = decode(parse(f))
    if (path.basename(f) !== job.id + '.json') throw Error('编号不符')
    return job
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error
    throw Error('任务记录损坏，请核对 ' + f)
  }
}

export const folder = (r: Repo) => path.join(r.state, 'runs')
export function record(r: Repo, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw Error('任务编号无效')
  return path.join(folder(r), id + '.json')
}
export const put = (r: Repo, j: Job) => save(record(r, j.id), json(j.recordVersion ? decode(j) : j))
export const report = (r: Repo, id: string) => path.join(folder(r), id + '.md')
export const cancelFile = (r: Repo, id: string) => record(r, id) + '.cancel'

// Only bound the text entering a conversation. Never shorten the stored report or proof.
export function reportExcerpt(raw: string) {
  if (raw.length <= 4096) return raw
  const risk = /失败|阻塞|受阻|未验证|风险|回滚|缺口|未通过|\b(?:failed|blocked|error|risk|skip(?:ped)?|untested)\b/i
  const detail = /禁止|必须|约束|协议|注意|假设|根因|\bA[0-9]+\b/i
  const lines = raw.slice(1024, -1024).split('\n')
  const middle = [
    ...lines.filter((line) => risk.test(line)),
    ...lines.filter((line) => !risk.test(line) && detail.test(line)),
  ].join('\n')
  return toUSVString(
    '长报告已节选，未列出的检查不能视为通过。\n' +
    raw.slice(0, 1024) + '\n[节选，风险优先]\n' + middle.slice(0, 1536) + '\n[节选]\n' + raw.slice(-1024),
  )
}

export function scanJobs(r: Repo) {
  const history: Job[] = []
  const invalidRecords: string[] = []
  const dir = folder(r)
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^[0-9a-f-]{36}\.json$/.test(name)) continue
    try {
      history.push(readJob(path.join(dir, name)))
    } catch {
      invalidRecords.push(name.slice(0, -5))
    }
  }
  return { history, invalidRecords }
}

// All decisions about writes require a complete history. Display can report unreadable entries.
export function jobs(r: Repo): Job[] {
  const { history, invalidRecords } = scanJobs(r)
  if (invalidRecords.length)
    throw Error('任务记录损坏，无法确认当前任务，请核对 ' + invalidRecords.join(', '))
  return history
}

export function processState(j: Job) {
  if (j.status !== 'running') return 'stopped'
  if (live(j.pid, j.stamp)) return 'running'
  return j.child && live(j.child, j.childStamp) ? 'orphaned' : 'interrupted'
}

export const workerLost = (j: Job) => processState(j) === 'orphaned'
export function active(j: Job) {
  const state = processState(j)
  return state === 'running' || state === 'orphaned'
}

export function displayedStatus(j: Job, state = processState(j)) {
  return state === 'interrupted' ? 'interrupted' : j.status
}

export const byStart = (a: Job, b: Job) => a.start.localeCompare(b.start)
export const pending = (j: Job) => !['done', 'accepted', 'superseded', 'closed'].includes(j.status)

export function outstanding(r: Repo) {
  // Project settings are part of the evidence snapshot. Do not invalidate an outstanding delivery.
  const local = jobs(r).filter((j) => j.root === r.root && pending(j))
  let digest: string | undefined
  return (
    local.find(active) ??
    local.find(
      (j) => j.status === 'review' && j.snapshot && (j.delivery || j.snapshot === (digest ??= snapshot(r))),
    )
  )
}
