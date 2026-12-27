import fs from 'node:fs'
import { isolate } from './swarm-isolation.js'
import { sourceBundle } from './swarm-work.js'
import { slots, verifyReferences } from './admission.js'
import { planJob } from './dispatch.js'
import { policyDigest, workerPrompt } from './invocation.js'
import { cancelFile, jobs as history, put, report, type Job } from './jobs.js'
import { disjoint, ownership } from './ownership.js'
import { taskBaselines, taskFile } from './policy.js'
import { capture, captureDeliveries, stamp } from './runtime.js'
import { config } from './config.js'
import { file, locked, save, text, type Repo } from './workspace.js'
import { verifyProof, verifyReviews } from './verification.js'
import type { Config } from './schema.js'

export type Member = { name: string; task: string; files?: string[]; acceptanceIds?: string[] }

// The read-only planner supplies concrete files. Never interpret free-form goals
// or assignments as additional Markdown ownership, references or criteria.
export function assignments(r: Repo, batch: string, goal: string, team: Member[]) {
  const used: string[] = []
  const plans = team.map(({ name, task, files }) => {
    if (!files?.length) throw Error('自动开发分工缺少负责文件')
    for (const p of files) {
      if (
        p.trim() !== p ||
        /[:`\\]/.test(p) ||
        ownership(r, [p])[0] !== p ||
        /^(?:\.agent-workflow|\.codex|\.agents|\.claude)(?:\/|$)/i.test(p) ||
        fs.statSync(file(r.root, p), { throwIfNoEntry: false })?.isDirectory()
      )
        throw Error('自动分工须使用明确的项目文件 ' + p)
      disjoint([p], used)
      used.push(p)
    }
    const ref = 'swarm:' + batch + '/' + name + '.md'
    const body = [
      '共同目标 ' + JSON.stringify(goal),
      '拆分：@' + name + ' ' + JSON.stringify(task),
      ...files.map((p) => '负责路径：' + p),
      'A1: ' + JSON.stringify(task),
    ].join('\n')
    return { name, ref, body }
  })
  return plans.map(({ name, ref, body }) => {
    save(taskFile(r, ref), body)
    return name + '=' + ref
  })
}

// Reserve the entire cohort in one dispatch lock. Ordinary run/other swarms still
// see running jobs and cannot enter this worktree. Never relax slots() globally.
export function development(
  r: Repo,
  c: Config,
  batch: string,
  builds: string[],
  flags: (name: string, index: number) => string[],
  generated = false,
  projection?: Parameters<typeof isolate>[4],
  hostTools = false,
  previous?: string,
) {
  if (!c.roles.build || c.roles.build.readOnly) throw Error('项目没有可写的 build 角色')
  const planned = taskBaselines(r)
  const plans = builds.map((arg, i) => {
    const at = arg.indexOf('=')
    const name = at < 0 ? (builds.length === 1 ? 'builder' : 'dev' + (i + 1)) : arg.slice(0, at)
    const task = arg.slice(at + 1)
    if (!generated && task.startsWith('swarm:')) throw Error('不能重用 Swarm 内部分工')
    if (!task.trim() || task.startsWith('-')) throw Error('需要有效的任务书')
    const { job } = planJob(r, c, 'build', task, ['--wait', ...flags(name, i)], undefined, undefined, planned,hostTools)
    return { name, job }
  })
  const scope = plans.flatMap((p) => p.job.owns ?? [])
  for (const { job } of plans) {
    if (!job.owns?.length) throw Error('隔离开发的任务书必须明确负责路径')
    // A handwritten path may grant a directory that does not exist yet.
    // Generated assignments always grant individual files, including new files.
    job.directories = generated ? [] : job.owns.filter(p => {
      const entry = fs.lstatSync(file(r.root, p), { throwIfNoEntry: false })
      return !entry || entry.isDirectory()
    })
  }
  const publication = { owns: scope, directories: plans.flatMap(p => p.job.directories!) }
  for (let i = 0; i < scope.length; i++) disjoint([scope[i]], scope.slice(i + 1))
  const auto = plans.length === 1 && !builds[0].includes('=') && scope.length > 1
  const split = auto
    ? '开发任务书 ' + JSON.stringify(plans[0].job.task) + '。授权路径 ' + JSON.stringify(scope)
    : undefined
  const members = auto
    ? []
    : plans.map(({ name, job }) => ({
        name,
        task: '按任务书 ' + job.task + ' 实现和自测',
        files: job.owns?.length ? job.owns : ['任务书限定范围'],
      }))
  const writers = new Map<string, Job>()
  let area: Awaited<ReturnType<typeof isolate>> | undefined
  let starting: {name:string; root:string; sources:ReadonlyMap<string,string>; ready:Promise<void>} | undefined
  let before: ReturnType<typeof capture> | undefined
  function check(j: Job, observed = taskBaselines(r)) {
    if (observed(j.task) !== j.baseline) throw Error('任务书、分支或 HEAD 已变更')
    verifyReferences(r, j, c)
    if (fs.existsSync(cancelFile(r, j.id))) throw Error('实现任务已取消')
  }
  function checkDispatch(j: Job) {
    check(j)
    if (policyDigest(config(r), j) !== j.policyDigest) throw Error('派发策略已变化')
  }
  async function reserve(team: Member[], opening?: {
    sources:()=>ReadonlyMap<string,string>|undefined
    verify:(root:string, files:string[])=>void
    monitor:(ready:Promise<void>)=>void
  }) {
    let approved = plans
    if (auto) {
      const selected = team.flatMap((w) => w.files ?? [])
      if (
        team.length < 2 ||
        team.some((w) => !w.files?.length) ||
        selected.length !== scope.length ||
        scope.some((p) => !selected.includes(p))
      )
        throw Error('分工必须完整、互斥且不超出原任务书负责路径')
      const splitBase = taskBaselines(r)
      approved = team.map((w, i) => {
        const { job } = planJob(r, c, 'build', plans[0].job.task, ['--wait', ...flags(w.name, i)], undefined, undefined, splitBase,hostTools)
        if (job.baseline !== plans[0].job.baseline || job.references !== plans[0].job.references)
          throw Error('拆分期间原始任务发生变化')
        const directories = publication.directories.filter(p => w.files!.includes(p))
        return { name: w.name, job: { ...job, owns: w.files, directories } }
      })
    }
    locked(r.state, () => {
      const start = new Date().toISOString()
      const identity = stamp(process.pid)
      const prior = history(r)
      const observed = taskBaselines(r)
      const settings = config(r)
      for (const { job } of approved) {
        slots(r, c, job, prior)
        check(job, observed)
        if (policyDigest(settings, job) !== job.policyDigest) throw Error('派发策略已变化')
        job.allocation = { mode: approved.length > 1 ? 'group' : 'single', batch, size: approved.length }
        job.start = start
        job.pid = process.pid
        job.stamp = identity
        if (auto || generated) job.swarmPartition = true
      }
      before = capture(r, publication, 'before')
      if (previous && previous !== before.full) throw Error('上次交付后现场已变更，请重新规划')
      for (const { name, job } of approved) {
        put(r, job)
        writers.set(name, job)
      }
    })
    // Only overlap the model's first response. Keep the same independent
    // checkout, complete copy and final original-workspace check.
    let offer: {root:string;sources:ReadonlyMap<string,string>} | undefined
    const building = isolate(r, batch, writers, before!.full, projection, hostTools,
      opening && generated && hostTools && !previous ? root=>{
        const sources=opening.sources()
        if (sources) offer={root,sources}
      } : undefined)
    if (offer && opening) {
      const {root,sources}=offer
      const [{name,job}]=approved
      const ready=building.then(value=>{
        const files=job.owns!
        checkDispatch(job)
        opening.verify(root,files)
        const expected=sourceBundle('',files,true,sources)
        if (!expected || files.length!==sources.size || value.root(name)!==root ||
            sourceBundle(root,files,true)!==expected) throw Error('作者开场与独立副本不符，停止执行')
        area=value
      })
      starting={name,root,sources,ready}
      opening.monitor(ready)
    } else area=await building
    return [...writers].map(([name, job]) => ({
      name,
      id: job.id,
      files: job.owns ?? [],
      provider: job.provider,
    }))
  }
  function prompt(j: Job) {
    checkDispatch(j)
    j.attempts++
    put(r, j)
    const inline = generated && j.task.startsWith('swarm:')
    const instruction = workerPrompt(r, c, j, inline ? 'board' : 'swarm')
    if (inline) return instruction
    return (
      instruction +
      (j.provider !== 'codex' ? '\n' + text(taskFile(r, j.task)) : '') +
      '\n本轮按 Swarm 结构化回执返回。任务书可能同时分给其他人，严格限定本人范围 ' +
      JSON.stringify(j.owns?.length ? j.owns : '按任务书') +
      '。只在 message 中报告本人结果，缺少同伴工作可先点名。'
    )
  }

  function verifying() {
    return area!.assemble()
  }
  function finish(problem?: string, proof?: string, handoff?: () => void) {
    if (!writers.size || !before) return
    const initial = before
    return locked(r.state, () => {
      const reason = (e: unknown) => e instanceof Error && e.message.trim() || '发布过程中发生未知异常'
      let error = problem === undefined ? undefined : problem.trim() || '交付已终止'
      let accept = false
      let rollback: (() => void) | undefined
      if (error === undefined) {
        try {
          const settings = config(r)
          const policy = settings.preferences
          const preflight = taskBaselines(r)
          accept =
            generated &&
            !policy.crossReview.includes('build') &&
            !policy.independentReview.includes('build')
          if (accept) {
            if (!proof || !/^A1[:：]\s*\S/.test(proof.trim())) throw Error('验证者缺少 A1 验收依据')
            proof = proof.trim().replace(/^A1：/, 'A1:')
          }
          for (const j of writers.values()) {
            check(j, preflight)
            if (policyDigest(settings, j) !== j.policyDigest) throw Error('派发策略已变化')
            if (!j.attempts || !fs.existsSync(report(r, j.id))) throw Error('实现者缺少交付报告')
            if (accept) {
              verifyProof(j, policy, proof!)
              verifyReviews(j, policy, [])
            }
          }
          rollback = area!.apply()
          const after = capture(r, publication)
          if (initial.outside !== after.outside)
            throw Error('团队负责路径以外出现修改，保留现场，请核对差异')
          const published = taskBaselines(r)
          const current = config(r)
          for (const j of writers.values()) {
            check(j, published)
            if (policyDigest(current, j) !== j.policyDigest) throw Error('写回时策略已变化')
            j.revision = j.baseline
            j.initialSnapshot = initial.full
            j.snapshot = after.full
          }
          const jobs = [...writers.values()]
          const deliveries = captureDeliveries(r, jobs, after.full)
          const end = new Date().toISOString()
          for (const [i, job] of jobs.entries()) {
            job.delivery = deliveries[i]
            job.end = end
            job.status = accept ? 'done' : 'review'
            if (accept) {
              job.confirmedAt = end
              job.evidence = proof
            }
            job.child = job.error = undefined
            put(r, job)
          }
          // Remain under the same workspace lock and keep rollback available
          // through the last mandatory local record. Remote reporting follows seal.
          handoff?.()
        } catch (e) {
          accept = false
          error = reason(e)
          try {
            rollback?.()
          } catch (conflict) {
            error += '。' + reason(conflict)
          }
        }
      }
      if (error) {
        const end = new Date().toISOString()
        for (const j of writers.values()) {
          j.end = end
          j.status = fs.existsSync(cancelFile(r, j.id)) ? 'cancelled' : 'failed'
          j.error = error
          j.child = j.confirmedAt = j.delivery = j.evidence = undefined
          j.snapshot = j.initialSnapshot = j.revision = undefined
          try { put(r, j) }
          catch (e) { error += '。任务记录待核实 ' + j.id + ' ' + reason(e) }
        }
      }
      writers.clear()
      if (error !== undefined && problem === undefined) throw Error(error)
      return accept ? 'done' : 'review'
    })
  }
  return {
    starting:()=>starting,
    root(name: string) {
      if (!area && starting) throw Error('开发工作区尚未就绪')
      if (!area && name === 'verifier') throw Error('缺少待验收版本')
      return area?.root(name) ?? r.root
    },
    publicationDigest: () => area!.publicationDigest(),
    publicationScope: (root: string, observed: string, compare?:readonly string[]) => area!.publicationScope(root, observed, compare),
    prepareReview(): string {
      if (!area) throw Error('开发工作区尚未就绪')
      return area.prepareReview()
    },
    cleanup: () => area?.clear(),
    split,
    members,
    writers,
    reserve,
    prompt,
    finish,
    verifying,
    cancelled: () => [...writers.values()].some((j) => fs.existsSync(cancelFile(r, j.id))),
    started(j: Job, pid: number) {
      j.child = pid
      put(r, j)
    },
    record(j: Job, message: string) {
      const f = report(r, j.id)
      save(f, message + (fs.existsSync(f) ? '\n\n---\n此前报告\n' + fs.readFileSync(f, 'utf8') : ''))
      j.child = undefined
      put(r, j)
    },
  }
}
