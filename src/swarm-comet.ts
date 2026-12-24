import { history } from './studio.js'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { artifactRoot, nativeJson } from './comet.js'
import { config } from './config.js'
import { policyDigest } from './invocation.js'
import { readJob, record, type Job } from './jobs.js'
import { baseline } from './policy.js'
import { snapshot } from './runtime.js'
import { constraints, summarize } from './swarm-contract.js'
import { safeMessage } from './swarm-work.js'
import { file, hash, locked, save, text, type Repo } from './workspace.js'

const nonempty = z.string().trim().min(1)
const build = z.object({
  schema: z.literal('comet.native.task-result.v1'), phase: z.literal('build'),
  status: z.literal('active'), change: nonempty, workspace: z.object({ projectRoot: nonempty }),
  task: z.object({
    role: z.literal('build'), actionId: nonempty, session: nonempty, status: z.literal('running'),
    projectRoot: nonempty, readOnly: z.literal(false), originalRequest: z.string().nullish(),
    candidateId: z.unknown().optional(), checks: z.unknown().optional(),
    artifacts: z.object({ brief: nonempty, specs: z.array(z.unknown()) }),
    acceptance: z.array(z.object({
      id: z.string().regex(/^A[1-9]\d*$/), text: nonempty, result: nonempty,
      reason: z.object({ text: z.string(), truncated: z.boolean() }).nullish(),
    })).min(1),
    child: z.null().optional(), scope: z.null().optional(),
  }),
  resultTemplate: z.object({ status: z.literal('succeeded'), output: z.object({
    addressedAcceptanceIds: z.array(nonempty), requireIndependentReview: z.boolean(),
  }) }),
  next: z.object({ commandArgs: z.array(z.string()) }),
  details: z.unknown(),
})
const status = z.object({
  schema: z.literal('comet.native.sdk-status.v1'), runtimeFormat: z.literal('sdk'),
  name: nonempty, phase: z.literal('build'), status: z.literal('active'),
  workspace: z.object({ projectRoot: nonempty, bindingState: z.literal('aligned') }),
  diagnostics: z.object({ healthy: z.literal(true) }),
  progress: z.object({
    children: z.array(z.unknown()).length(0), decisionRequired: z.literal(false),
    active: z.array(z.object({ stepId: z.literal('build.builder'),
      status: z.enum(['pending', 'running']), sessionId: z.string().optional() })).length(1),
  }),
  activeActions: z.array(z.object({
    id: nonempty, inputHash: nonempty, claim: z.object({ sessionId: nonempty, token: nonempty }),
  })).optional(),
})
const check = z.object({
  name: nonempty, result: z.literal('passed'), note: nonempty, acceptanceIds: z.array(nonempty).optional(),
})
const receipt = z.object({
  publication: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  key: nonempty, run: z.uuid(), jobs: z.array(z.uuid()).min(1), snapshot: nonempty,
  summary: nonempty, checks: z.array(check).min(1), independent: z.boolean(),
})
type Check = z.infer<typeof check>
type Item = { id: string; text: string }
type Assignment = { name: string; task: string; files?: string[]; acceptanceIds?: string[] }
const owner = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/), files: z.array(nonempty).min(1),
  acceptanceIds: z.array(nonempty).min(1), job: z.uuid(), batch: z.uuid(),
})
const roster = z.object({
  shape: nonempty, action: nonempty, digest: nonempty,
  members: z.array(owner).min(1).max(6), constraints: z.array(nonempty),
})
type Owner = z.infer<typeof owner>
type Task = z.infer<typeof build>['task']

// A hint only. An incomplete map can never narrow the next dispatch.
export function repairOwners(items: Item[], failed: string[], members: Owner[]) {
  const ids = new Set(items.map(a => a.id))
  const covered = new Set<string>()
  if (!failed.length || failed.some(id => !ids.has(id)) ||
      new Set(members.map(m => m.name)).size !== members.length) return
  for (const member of members) {
    const links = member.acceptanceIds
    if (!links.length || new Set(links).size !== links.length || links.some(id => !ids.has(id))) return
    for (const id of links) covered.add(id)
  }
  if (covered.size !== ids.size) return
  return members.filter(m => m.acceptanceIds.some(id => failed.includes(id)))
}

// Persist only a content fingerprint, never source bytes or a model's previous
// prompt. Comet changes its own state files between Build and Verify.
function fingerprint(r: Repo, { brief, specs }: Task['artifacts'], members: Owner[], rules: string[]) {
  const digest = createHash('sha256').update(JSON.stringify([members, rules]))
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const docs = [brief, ...z.array(nonempty).parse(specs)]
  for (const source of [...docs, ...members.flatMap(m => m.files)]) {
    const p = file(r.root, source)
    const st = fs.lstatSync(p)
    if (!st.isFile() || st.nlink !== 1) throw Error('交付文件不可复用')
    digest.update(JSON.stringify([source, st.mode, st.size]))
    const fd = fs.openSync(p, 'r')
    try {
      let count
      while ((count = fs.readSync(fd, buffer)) > 0) digest.update(buffer.subarray(0, count))
    } finally { fs.closeSync(fd) }
  }
  return digest.digest('hex')
}

function priorRoster(r: Repo, task: Task, shape: string, failed: string[]) {
  if (!failed.length || !task.candidateId || !Array.isArray(task.checks)) return
  try {
    // Bind to the exact previous candidate and its official check references.
    // Never choose a run by project name, latest file or a model's prose.
    const runs = new Set(task.checks.map(c => typeof c?.note === 'string'
      ? / · swarm board ([0-9a-f-]{36})$/.exec(c.note)?.[1] : undefined).filter(Boolean))
    if (runs.size !== 1) return
    const run = z.uuid().parse([...runs][0])
    const saved = roster.parse(JSON.parse(text(file(r.state, 'swarm/' + run + '/owners.json'))))
    if (saved.shape !== shape || saved.action !== task.candidateId || !saved.members.some(m => m.batch === run)) return
    const targets = repairOwners(task.acceptance, failed, saved.members)
    if (!targets?.length || targets.length === saved.members.length) return
    for (const m of saved.members) {
      const j = readJob(record(r, m.job))
      if (j.id !== m.job || j.root !== r.root || j.role !== 'build' || j.readOnly || j.status !== 'done' ||
          j.allocation?.batch !== m.batch || j.task !== 'swarm:' + m.batch + '/' + m.name + '.md' ||
          JSON.stringify(j.owns) !== JSON.stringify(m.files)) return
    }
    if (fingerprint(r, task.artifacts, saved.members, saved.constraints) !== saved.digest) return
    return {
      members: saved.members,
      plan: {
        workers: targets.map(({ name, files, acceptanceIds }) => ({
          name, files, acceptanceIds,
          task: '按正式退回原因修复 ' + acceptanceIds.filter(id => failed.includes(id)).join('、') +
            '，仅修改本人负责文件并自测。若需未派发的负责人修改其他文件，报告受阻和具体依赖。',
        })),
        constraints: constraints(saved.constraints),
        allNames: saved.members.map(m => m.name),
        allFiles: saved.members.map(m => m.files),
      },
    }
  } catch { return }
}
const observation = z.strictObject({
  id: nonempty, method: nonempty, expected: nonempty, observed: nonempty, passed: z.literal(true),
  acceptanceIds: z.array(nonempty),
})

// Reuse a K observation for several A items only when the verifier explicitly
// links them. Additional A observations cover requirements outside the K rules.
export function linkChecks(items: Item[], reply: { checks: unknown }, rules: string[]) {
  const parsed = z.array(observation).safeParse(reply.checks)
  if (!parsed.success) throw Error('Comet 需要逐条实测并标明 acceptanceIds')
  const ids = new Set(items.map(a => a.id))
  const linked = new Set<string>()
  const shared = []
  const extra = []
  for (const { acceptanceIds, ...row } of parsed.data) {
    if (new Set(acceptanceIds).size !== acceptanceIds.length || acceptanceIds.some(id => !ids.has(id)))
      throw Error('Comet 验收关联重复或编号无效')
    if (ids.has(row.id)) {
      if (!acceptanceIds.includes(row.id)) throw Error('补测须关联对应的验收项')
      extra.push(row)
    } else shared.push(row)
    for (const id of acceptanceIds) linked.add(id)
  }
  if (linked.size !== ids.size) throw Error('Comet 验收依据未覆盖全部 Shape 条目')
  const extraIds = [...new Set(extra.map(c => c.id))]
  summarize([...rules, ...extraIds.map(id => items.find(a => a.id === id)!.text)],
    [...shared, ...extra], [...rules.map((_, i) => 'K' + (i + 1)), ...extraIds])
  reply.checks = shared
  return parsed.data.map(c => ({
    name: c.id + ' ' + c.method, result: 'passed' as const,
    note: '预期 ' + c.expected + '，实测 ' + c.observed,
    ...(c.acceptanceIds.length ? { acceptanceIds: c.acceptanceIds } : {}),
  }))
}

export function cometBuild(r: Repo, change: string, session: string, review?: string) {
  if (!change || !session || [change, session].some(s => /^-|[\r\n\0]|^\s|\s$/.test(s)) ||
      (review !== undefined && !['current-session', 'independent'].includes(review)))
    throw Error('需要 Comet 变更名及真实会话，--review 仅支持 current-session 或 independent')
  function current(projection: unknown = nativeJson(r, ['status', change])) {
    const state = status.safeParse(projection)
    if (!state.success || state.data.name !== change || path.relative(r.root, state.data.workspace.projectRoot))
      throw Error('只接受当前工作区已确认的普通 Comet Build，Shape、Supervisor 及其他阶段按官方流程继续')
    const active = state.data.progress.active[0]
    if (active.status === 'pending') return
    const actions = state.data.activeActions
    if (active.sessionId !== session || actions?.length !== 1 || actions[0].claim.sessionId !== session)
      throw Error('Comet Build 不属于当前会话')
    return actions[0]
  }
  const previous = current()
  // Request the post-claim projection in the same round trip, never forward it to workers.
  const parsed = build.safeParse(nativeJson(r, ['next', change, '--session', session, '--details']))
  if (!parsed.success) throw Error('未取得普通 Comet Build，请按官方任务继续')
  const { task, workspace, resultTemplate, next } = parsed.data
  const ids = task.acceptance.map(a => a.id)
  const expected = ['comet', 'native', 'next', change, '--action', task.actionId, '--session', session,
    '--result', '<result-json-file>', '--project-root', workspace.projectRoot, '--json']
  if (parsed.data.change !== change || task.session !== session || path.relative(r.root, task.projectRoot) ||
      path.relative(r.root, workspace.projectRoot) || JSON.stringify(next.commandArgs) !== JSON.stringify(expected) ||
      new Set(ids).size !== ids.length || JSON.stringify(resultTemplate.output.addressedAcceptanceIds) !== JSON.stringify(ids))
    throw Error('Comet 的会话、工作区、验收编号或回报协议不一致')
  const action = current(parsed.data.details)
  if (!action || action.id !== task.actionId || (previous && JSON.stringify(previous) !== JSON.stringify(action)))
    throw Error('Comet Build 领取状态已变化')
  const key = hash(JSON.stringify([r.root, change, action]))
  const journal = file(r.state, 'swarm/comet/' + key + '.json')
  const independent = resultTemplate.output.requireIndependentReview || review === 'independent'
  const returned = task.acceptance.filter(a => a.result === 'failed' || a.result === 'blocked')
  if (returned.some(a => a.reason?.truncated))
    throw Error('Comet 退回原因被截断，先按官方记录核对完整要求')
  const shape = hash(JSON.stringify([r.root, change, task.originalRequest, task.artifacts,
    task.acceptance.map(a => [a.id, a.text])]))
  const prior = task.acceptance.every(a => ['failed', 'blocked', 'passed'].includes(a.result))
    ? priorRoster(r, task, shape, returned.map(a => a.id)) : undefined
  const prefix = [
    'Comet Build ' + change + '，只处理已确认范围。先查阅 ' + JSON.stringify(task.artifacts),
    task.originalRequest ?? '', ...task.acceptance.map(a => a.id + '\n' + a.text),
    ...(returned.length ? ['优先派发以下返工，保留已通过的实现，仍须复验全部条目。',
      ...returned.map(a => a.id + ' ' + a.result + ' ' + (a.reason?.text ?? ''))] : []),
    '禁止修改 Comet 文档、运行状态或调用 Comet。由主会话回报。',
  ].join('\n')
  if (safeMessage(prefix) !== prefix) throw Error('Comet 任务包含疑似敏感信息，停止转发')
  const protectedRoot = path.posix.join(artifactRoot(r), 'comet').toLowerCase()
  function guard() {
    if (hash(JSON.stringify([r.root, change, current()])) !== key)
      throw Error('Comet 任务已变化，停止写回或回报')
  }
  async function resume(required = false) {
    if (!fs.existsSync(journal)) {
      if (required) throw Error('缺少本次 Comet 待回报记录，请核对当前任务')
      return false
    }
    const raw = text(journal)
    const saved = receipt.parse(JSON.parse(raw))
    const rows = await history(saved.run, path.basename(r.state))
    const intent = rows.findLast(e => e.type === 'work' && e.kind === 'review' &&
      e.name === 'verifier' && e.detail.startsWith('发布意图 · '))
    if (rows.at(-1)?.type !== 'done' || ((intent || saved.publication) &&
        (intent?.type !== 'work' || intent.detail !== '发布意图 · ' + saved.publication)))
      throw Error('Swarm 发布状态待核实，缺少对应的 daemon 完成记录，停止 Comet 回报')
    return locked(r.state, () => {
      if (text(journal) !== raw) throw Error('Comet 待回报记录已变化')
      if (saved.key !== key || snapshot(r) !== saved.snapshot) throw Error('Comet 待回报版本已变化，请重新核对')
      const settings = config(r)
      for (const id of saved.jobs) {
        const j = readJob(record(r, id))
        if (j.root !== r.root || j.allocation?.batch !== saved.run || j.status !== 'done' ||
            j.snapshot !== saved.snapshot || j.baseline !== baseline(r, j.task) ||
            j.policyDigest !== policyDigest(settings, j))
          throw Error('Swarm 交付待复查或已变化，请先完成原任务复查，勿重复派发')
      }
      guard()
      const separate = saved.independent || independent
      const result = nativeJson(r, ['next', change, '--action', task.actionId, '--session', session,
        '--result', '-', '--review', separate ? 'independent' : 'current-session'], {
        status: 'succeeded', output: {
          summary: saved.summary, addressedAcceptanceIds: ids, checks: saved.checks,
          knownLimits: [], requireIndependentReview: separate,
        },
      })
      return { type: 'comet', swarm: saved.run, change, action: task.actionId, data: result }
    })
  }
  return {
    prefix, resume, guard,
    repair: prior?.plan,
    instruction: '每条 checks 增加 acceptanceIds 字符串数组，显式关联有实测依据的 Shape 编号 ' +
      ids.join('、') + '。每个编号必须覆盖。共同约束以外的验收项另加同格式检查，id 用对应 A 编号。不要重复填写已有观测。',
    protect(files: string[]) {
      for (const raw of files) {
        const p = path.posix.normalize(raw.replaceAll('\\', '/')).toLowerCase()
        if (['.comet', protectedRoot].some(root => p === root || p.startsWith(root + '/')))
          throw Error('Swarm 成员不得修改 Comet 状态或正式变更文档')
      }
    },
    link: (reply: { checks: unknown }, rules: string[]) => linkChecks(task.acceptance, reply, rules),
    save(run: string, jobs: Job[], summary: string, observations: Check[], commands: string[], candidate: string,
      workers: Assignment[], rules: string[], usedRepair: boolean, publication: string) {
      const checks = [
        ...observations,
        ...commands.map(name => ({ name, result: 'passed' as const, note: '本轮集成检查退出码 0' })),
      ].map(c => ({ ...c, note: c.note + ' · 验收目录 ' + candidate + ' · swarm board ' + run }))
      const entry = receipt.parse({
        publication, key, run, jobs: jobs.map(j => j.id), snapshot: jobs[0].snapshot, summary, checks, independent,
      })
      save(journal, JSON.stringify(entry))
      // The official handoff remains valid if this optional routing hint is
      // missing. Preserve the other owners across alternating revisions.
      try {
        if (!workers.length || workers.length !== jobs.length || (usedRepair && !prior)) return
        const members = new Map((usedRepair ? prior!.members : []).map(m => [m.name, m]))
        for (const w of workers) {
          const job = jobs.find(j => j.task === 'swarm:' + run + '/' + w.name + '.md')
          if (!job || !job.owns?.length || JSON.stringify(job.owns) !== JSON.stringify(w.files)) return
          members.set(w.name, owner.parse({ ...w, job: job.id, batch: run }))
        }
        const team = [...members.values()]
        if (!repairOwners(task.acceptance, ids, team)) return
        const shared = constraints(rules)
        const data = roster.parse({ shape, action: task.actionId, members: team,
          constraints: shared, digest: fingerprint(r, task.artifacts, team, shared) })
        save(file(r.state, 'swarm/' + run + '/owners.json'), JSON.stringify(data))
      } catch { /* A later revision will use normal planning. */ }
    },
  }
}
