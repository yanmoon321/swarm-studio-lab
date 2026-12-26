import fs from 'node:fs'
import path from 'node:path'
import { builtin } from './providers.js'
import { repo } from './workspace.js'
import { history } from './studio.js'
import { swarm } from './swarm.js'
import { collaborationEvidence, sharedRules } from './swarm-review.js'
import { restoreCases } from './swarm-replay.js'
import { restoreContext } from './swarm-context.js'
import { restoreSandbox, restoreProfile } from './swarm-sandbox.js'
import { probeModule } from './swarm-native-probe.js'
import { reviewTurn } from './swarm-isolation.js'
import type { Entry } from '../web/protocol.js'

// Invoked only by the daemon. Never replay argv, write permissions or commands from a journal.
const [previous, id, mode] = process.argv.slice(2)
const note = process.env.SWARM_RECOVERY_NOTE?.trim()
delete process.env.SWARM_RECOVERY_NOTE
if (
  ![previous, id].every((key) => /^[0-9a-f-]{36}$/.test(key)) ||
  (mode !== 'retry' && mode !== 'restore')
)
  throw Error('恢复参数无效')
const r = repo()
if (path.relative(fs.realpathSync(process.cwd()), r.root)) throw Error('工作区已移动')
const rows = await history(previous, path.basename(r.state))
const end = rows.at(-1)
const retry = mode === 'retry'
const routes = new Map<string, Extract<Entry, { type: 'active' }>>()
const tasks = new Map<string, string>()
const messages: string[] = []
let goal = ''
for (const e of rows) {
  if (e.type === 'active') routes.set(e.name, e)
  if (e.type === 'control' && e.action === 'remove') tasks.delete(e.name)
  if (e.type === 'post') {
    if (e.from === 'user' && !goal) {
      goal = e.message
      continue
    }
    if (e.from === 'coordinator' && e.to.length === 1) tasks.set(e.to[0], e.message)
    messages.push(
      JSON.stringify({ seq: e.seq, from: e.from, to: e.to, message: e.message.slice(0, 900) }),
    )
  } else if (e.type === 'work' && ['error', 'blocked', 'result', 'test'].includes(e.kind)) {
    messages.push(
      JSON.stringify({ seq: e.seq, from: e.name, kind: e.kind, detail: e.detail.slice(0, 300) }),
    )
  } else if (e.type === 'failed') messages.push(JSON.stringify({ failure: e.message.slice(0, 500) }))
}
if (
  !goal ||
  (end?.type !== 'failed' && !(retry && end?.type === 'done')) ||
  (retry && !routes.has('verifier'))
)
  throw Error('当前会话不能恢复')
const primary = routes.get('verifier') ?? routes.get('coordinator') ?? routes.values().next().value
if (!primary || !builtin(primary.provider)) throw Error('需通过主会话确认原执行平台')
if (tasks.size < 2)
  for (const [name, task] of [
    ['inspector', '核对实际工作区、遗留文件和上一轮交付'],
    ['reviewer', '核对原始目标、阻塞与未完成事项'],
  ]) {
    if (!tasks.has(name)) tasks.set(name, task)
    if (tasks.size >= 2) break
  }
const workers = retry
  ? []
  : [...tasks].map(([name, task]) => ({
      name,
      task: '仅核实原职责完成情况，不修改。' + task.slice(0, 1600),
    }))
const args = [
  '--platform',
  primary.provider,
  '--platform',
  'verifier=' + primary.provider,
  '--max-turns',
  '12',
  '--timeout',
  '300',
  '--json',
]
if (primary.model) args.push('--model', primary.model)
if (primary.effort) args.push('--effort', primary.effort)
for (const w of workers) {
  const p = routes.get(w.name)?.provider ?? primary.provider
  if (!builtin(p)) throw Error('自定义执行器需要主会话确认')
  args.push('--platform', w.name + '=' + p)
}
// Recover the original coordinator post even if the recent-message window
// rolled over or the interrupted session was itself a read-only retry.
let source = rows
let sourceId = previous
const replay: unknown[] = []
const seen = new Set([previous])
while (true) {
  replay.push(...restoreCases(path.join(r.state, 'swarm'), source))
  const parent = source.find((e) => e.type === 'control' && (e.action === 'retry' || e.action === 'restore'))
  if (parent?.type !== 'control') break
  if (!/^[0-9a-f-]{36}$/.test(parent.value) || seen.has(parent.value)) throw Error('恢复链无效')
  seen.add(parent.value)
  sourceId = parent.value
  source = await history(parent.value, path.basename(r.state))
}
const rules = source.flatMap((e) => (e.type === 'post' && sharedRules(e)) || [])
// Only the original host's private policy can enable automatic execution.
// User notes, model outputs and replay data never select a command runner.
const records = source.flatMap(e =>
  e.type === 'work' && e.name === 'coordinator' && e.kind === 'read' ? [e.detail] : [])
const policyDir = path.join(r.state,'swarm',sourceId)
const policy = restoreSandbox(policyDir, records)
if (policy) args.push('--sandbox-checks')
// Old runs explicitly authorized bwrap. Never widen that authorization.
if (policy === 'bwrap-v1') process.env.SWARM_SANDBOX_BACKEND = 'bwrap'
const profile = restoreProfile(policyDir,records)
if (profile?.deps) args.push('--node-deps')
if (profile?.probe) args.push('--probe',profile.probe)
if (profile?.tools) args.push('--isolated-tools',profile.tools)
for (const entry of profile?.entries?.names ?? []) args.push('--probe-entry',entry)
if (profile?.contracts) args.push('--typed-contracts')
const probeGroups = source.flatMap((e) => e.type === 'receipt' && e.files.some((p) =>
  p.endsWith('.cjs') || (profile?.probe && probeModule(p,profile.probe))) ? [e.files] : [])
// A targeted revision still needs the original cross-module probe on retry.
const scope = path.join(r.state, 'swarm', sourceId, 'probe-scope.json')
if (fs.existsSync(scope)) {
  const groups: unknown = JSON.parse(fs.readFileSync(scope, 'utf8'))
  if (!Array.isArray(groups) || !groups.every(g => Array.isArray(g) && g.every(p => typeof p === 'string')))
    throw Error('返工验收范围无效')
  for (const group of groups)
    if (!probeGroups.some(g => JSON.stringify(g) === JSON.stringify(group))) probeGroups.push(group)
}
// Follow the original run, including when a previous read-only retry succeeded.
// Only a failed write with a verifier can have an unpublished target.
const candidateTurn = reviewTurn(source)
const board = [
  candidateTurn
    ? '本次只读核对原运行第 ' + candidateTurn + ' 轮合并候选，不写回。'
    : '本次只读核对当前工作区。结论仅适用于当前现场，不能证明历史候选通过。',
  ...rules.map((rule, i) => 'K' + (i + 1) + ' ' + rule),
  ...collaborationEvidence(source),
  ...messages.slice(-16),
  ...(note ? ['用户补充 ' + JSON.stringify(note)] : []),
].join('\n')
const context = restoreContext(r.root, path.join(r.state, 'swarm', sourceId), source, goal)
await swarm([...args, '--', goal], false, { previous, sourceId, id, mode, workers, board, rules, probeGroups, replay, context, candidateTurn,
  dependencies:profile?.deps, entryDigest:profile?.entries?.digest, windows:profile?.windows })
