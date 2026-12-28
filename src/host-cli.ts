import { toolName, writeIntent } from './write-intent.js'
import { childSession, workerId } from './actor.js'
import * as fs from 'node:fs'
import { type Repo, hasConfig, repo, file, text } from './workspace.js'
import type { Stage } from './schema.js'
import { hostArg } from './host-context.js'
import { hostStatus, launchTools, shells } from './hosts.js'
import { backlog, reviewSkills, template, handoffPrompt, validate } from './docs.js'

const configured = new Set([
  'handoff', 'done', 'reject', 'retry', 'close', 'cancel', 'backlog',
  'doctor', 'worktree', 'run', 'check-task', 'check', 'validate',
])

export async function hostCommand(action: string, args: string[]) {
  if (action === 'swarm-post' || action === 'swarm-read' || action === 'swarm-assert')
    return (await import('./swarm-mail.js')).memberMail(action, args)
  if (action === 'swarm' || action === 'delegate')
    return (await import('./swarm.js')).swarm(args, action === 'delegate')
  if (action === 'hook') {
    const h = hostArg(args, false)
    const event = JSON.parse(
      fs
        .readFileSync(0, 'utf8')
        .replace(/^\uFEFF/, '')
        .trim() || '{}',
    )
    if (args.includes('--start')) event.hook_event_name = 'SessionStart'
    if (args.includes('--tool')) event.hook_event_name = 'PreToolUse'
    const r: Repo = { ...repo(event.cwd || process.cwd()), host: h ?? 'codex' }
    if (!hasConfig(r.root)) {
      console.log('{}')
      return
    }
    const host = h ?? 'codex'
    // Only the standard coordinator shell can take the same no-write exit as hostHook.
    // Legacy hooks may require confirmation. Workers also have recursive dispatch checks.
    const name = toolName(event)
    const read =
      h && event.hook_event_name === 'PreToolUse' && !workerId() && !childSession(event) &&
      shells.includes(name) && !launchTools(h).includes(name) && writeIntent(r, h, event, true).skip
    const out = read ? {} : (await import('./session.js')).hostHook(r, undefined, host, event, !h)
    if (h === 'kiro' && typeof out !== 'string' && 'block' in out) {
      console.error(out.block)
      process.exitCode = 2
    } else if (typeof out === 'string') console.log(out)
    else if (h !== 'kiro' || Object.keys(out).length) console.log(JSON.stringify(out))
    return
  }
  const r: Repo = repo()
  if (action === 'stats') return (await import('./stats.js')).stats(r, args)
  if (['run', 'retry', 'doctor', 'config'].includes(action)) r.host = hostArg(args)
  if (['init', 'update', 'uninstall'].includes(action)) {
    const { install } = await import('./install.js')
    const { setup } = await import('./setup.js')
    const split = args.indexOf('--')
    const initComet = action === 'init' && args.includes('--comet')
    const cometArgs = initComet && split >= 0 ? args.splice(split).slice(1) : []
    if (initComet) args.splice(args.indexOf('--comet'), 1)
    const platform = cometArgs.indexOf('--platform')
    const claude =
      (platform >= 0 && cometArgs[platform + 1] === 'claude') || cometArgs.includes('--platform=claude')
    const result = install(r, action, args, action === 'init' ? await setup(r, args) : undefined, claude)
    if (initComet && result !== 'deferred') return (await import('./comet.js')).official(['init', ...cometArgs])
    return
  }
  if (action === 'assess') return (await import('./authority.js')).assess(r, args)
  if (action === 'config') return (await import('./settings.js')).settings(r, args)
  if (action === '_worker') return (await import('./execution.js')).worker(r, args[0])
  if (action === 'template' || reviewSkills.includes(action))
    return console.log(template(r, action === 'template' ? args[0] : action))
  if (action === 'ensure' || action === 'status') {
    if (action === 'status') for (const i of args.keys()) if (args[i] === '--active') args[i] = '--pending'
    const ensure = action === 'ensure'
    const h = hostArg(args)
    r.host = h
    const extra: Record<string, unknown> = {}
    if (ensure && args.some((a) => a !== '--json'))
      throw Error('用法 agent-workflow ensure [--host ID] [--json]')
    if (ensure) {
      if (workerId()) throw Error('执行者不管理项目接入')
      args.push('--pending')
      const { briefing } = await import('./session.js')
      const { config } = await import('./config.js')
      extra.instructions = briefing(r, config(r), args.includes('--json'))
    }
    if (h || ensure) {
      extra.host = h
        ? ensure
          ? (await import('./install.js')).ensureHost(r, h)
          : hostStatus(r, h)
        : { state: 'unknown', message: '主会话按所在平台传 --host，已跳过写入' }
      if (!args.includes('--json')) {
        console.log('主会话接入', extra.host)
        if (ensure) console.log(extra.instructions)
      }
    }
    return (await import('./job-query.js')).overview(r, args.includes('--json'), args, extra)
  }
  if (action === 'wait') return (await import('./monitor.js')).inspectJob(r, args[0], 'full')
  // A typo must not be reported as a missing project configuration.
  if (!configured.has(action)) throw Error('未知命令，请使用 agent-workflow help')
  const { config } = await import('./config.js')
  const c = config(r)
  if (action === 'handoff') {
    const { latest, prepare } = await import('./handoff.js')
    if (args.length) {
      const job = (await import('./jobs.js')).outstanding(r)
      if (job) console.warn('任务 ' + job.id + ' 尚未收尾。写入交接文档会影响工作区快照，请核对后再复验。')
      const p = prepare(r, c, args.join(' '))
      console.log(p.target)
      console.log(
        p.created
          ? '已创建交接草稿，主会话须补齐真实内容，复核后交付。'
          : '保留项目指定的固定文件，请先读取再补充。',
      )
    } else {
      const target = latest(r, c)
      const missing = validate(r, 'handoff', target)
      if (missing.length) throw Error('请补齐 ' + target + ' 的 ' + missing.join('、'))
      console.log(target + '\n' + handoffPrompt(r, target))
    }
    return
  }
  if (['done', 'reject', 'retry', 'close', 'cancel'].includes(action)) {
    return (await import('./lifecycle.js')).transition(r, c, action, args[0], args.slice(1))
  }
  if (action === 'backlog') return backlog(r, args)
  switch (action) {
    case 'doctor':
      return (await import('./doctor.js')).doctor(r, c)
    case 'worktree':
      return (await import('./git-workflow.js')).worktree(
        r,
        args[0],
        args[1],
        args[2] || c.preferences.base || 'HEAD',
        c.preferences.checkUpstream,
      )
    case 'run':
      return (await import('./dispatch.js')).run(r, c, args[0], args[1], args.slice(2))
    case 'check-task':
      if (args[0] === '--parallel') return (await import('./ownership.js')).checkParallel(r, args.slice(1))
      if (args.length !== 1) throw Error('check-task 每次检查一份任务书。并行分工只传分组路径。')
      const { checkTask } = await import('./policy.js')
      checkTask(r, c, text(file(r.root, args[0])), console.warn)
      return
    case 'check':
      return (await import('./git-workflow.js')).check(
        r,
        c,
        args[0] as Stage,
        args[0] === 'pre-push' && c.preferences.excludeDelivery.length && !process.stdin.isTTY
          ? fs.readFileSync(0, 'utf8')
          : '',
      )
    case 'validate': {
      const { latest } = await import('./handoff.js')
      const kind = args[0] as 'guide' | 'handoff'
      const target = args[1] || (kind === 'handoff' ? latest(r, c) : c.documents[kind])
      const missing = validate(r, kind, target)
      if (missing.length) throw Error('缺少内容：' + missing.join('、'))
      console.log('文档结构通过')
      if (kind === 'handoff') console.log(target + '\n' + handoffPrompt(r, target))
      return
    }
    default:
      throw Error('未知命令，请使用 agent-workflow help')
  }
}
