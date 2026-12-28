import { spawnSync } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'
import { platformId } from './host-context.js'
import { assertExternal, insideClaude } from './native-host.js'
import { active, jobs } from './jobs.js'
import { executable, firstDetected, parameters, validName } from './providers.js'
import { rolePolicy } from './roles.js'
import type { Config } from './schema.js'
import type { Repo } from './workspace.js'
import { intents } from './swarm-tools.js'
import { safeMessage } from './swarm-work.js'

export type Route = { provider: string; model?: string; effort?: string }

// A soft denial can precede a successful exit by many pages of diagnostics.
// Keep only a known partial keyword and whether this line mentioned permission.
export function agyDenials() {
  const words = ['auto-denied', 'soft-denied', 'permission', 'headless mode']
  const tokens = new RegExp(words.join('|') + '|[\\r\\n\\u2028\\u2029]', 'gi')
  const prefixes = words.flatMap(word => Array.from({ length: word.length - 1 }, (_, i) => word.slice(0, i + 1)))
    .sort((a, b) => b.length - a.length)
  let prefix = '', permission = false, denied = false
  return (chunk: string): boolean => {
    if (denied) return true
    const text = prefix + chunk
    for (const [token] of text.matchAll(tokens)) {
      const word = token.toLowerCase()
      if (word.length === 1) permission = false
      else if (word === 'permission') permission = true
      else if (word !== 'headless mode' || permission) {
        denied = true
        return true
      }
    }
    const tail = text.slice(-prefixes[0].length).toLowerCase()
    prefix = prefixes.find(part => tail.endsWith(part)) ?? ''
    return false
  }
}

// Only adapters with paired command start/result events can prove what ran
// after release. A dedicated reviewer may also lose its spare slot while
// planning, even when no developer is using the same provider.
export function reviewCapacity(
  route: Route, initial: number, workers: ReadonlyMap<string, number>, capacity: (provider: string) => number,
  controlled = false,
) {
  if ((!controlled && route.provider !== 'codex') || initial < 2) return false
  try { return (workers.get(route.provider) ?? capacity(route.provider)) === initial }
  catch { return false } // ordinary serial review remains mandatory
}

type Options = { platform?: string[]; worker?: string[]; model?: string; effort?: string; 'compact-startup'?: boolean; 'windows-mxc'?: boolean }

// Backend selection is independent of the permission profile. Forward only
// an explicit host request to the built-in Windows adapter. Do not probe by
// running project code, alter user settings, or retry with a different policy.
export function windowsSandbox(provider: string, enabled: boolean, os = process.platform) {
  if (!enabled || provider !== 'codex') return []
  if (os !== 'win32') throw Error('--windows-mxc 仅支持 Windows 本机 Codex 执行器')
  return ['-c', 'windows.sandbox="mxc"']
}

// Opt-in, native spelling compression only. Never disable skills, change
// the discovery budget or substitute the executable chosen by the host.
export function startupFlags(enabled: boolean, cwd: string) {
  const cache = new Map<string, boolean>()
  return (provider: string, exe: string, prefix: string[]) => {
    if (!enabled || provider !== 'codex') return []
    const key = JSON.stringify([exe, ...prefix])
    if (!cache.has(key)) {
      const result = spawnSync(exe, [...prefix, 'features', 'list'], {
        cwd, windowsHide: true, encoding: 'utf8', timeout: 2500, maxBuffer: 128 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      cache.set(key, !result.error && result.status === 0 &&
        /^compress_skill_paths[ \t]+(?:under development|experimental|stable)[ \t]+false\r?$/m.test(result.stdout))
    }
    return cache.get(key) ? ['--enable', 'compress_skill_paths'] : []
  }
}

export type Call = {
  type: 'call'
  id: number
  name: string
  task?: unknown
  prompt?: string // v2 daemons predating task_v1
  boardSize?: number
  earlyReview?: boolean
  provider?: string
  model?: string | null
  effort?: string | null
  extra?: boolean
}

// A daemon operation can select a model, never a new executable or flags.
// New readers borrow a previously authorised route, with readOnly enforced at launch.
export function callRoute(call: Call, assigned: Map<string, Route>): Route {
  let base = assigned.get(call.name)
  if (!base && call.extra) {
    base = assigned.get('verifier')
    if (base) assigned.set(call.name, base)
  }
  if (!base || (call.provider !== undefined && call.provider !== base.provider))
    throw Error('未授权的 Swarm 执行平台')
  const model = call.model ?? base.model
  if (
    model !== base.model &&
    model !== undefined &&
    (!/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(model) || model.includes('..') || model.includes('//'))
  )
    throw Error('无效的 Swarm 模型')
  if (call.effort != null && call.effort !== base.effort) throw Error('不允许修改推理档位')
  return { ...base, model }
}

// Only host arguments and local/project roles can choose a CLI. A planner
// assigns names and work, never an executable, flags or permissions.
export function routing(r: Repo, c: Config | undefined, writing: boolean, opts: Options) {
  const startup = startupFlags(!!opts['compact-startup'], r.root)
  const named = new Map<string, string>()
  const pool: string[] = []
  for (const spec of opts.platform ?? []) {
    const at = spec.indexOf('=')
    const id = platformId(spec.slice(at + 1))
    if (!validName(id)) throw Error('无效执行平台 ' + spec)
    if (at < 0) pool.push(id)
    else {
      const name = spec.slice(0, at)
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || named.has(name))
        throw Error('无效或重复的平台分配 ' + name)
      named.set(name, id)
    }
  }
  if (pool.length > 6) throw Error('最多分配 6 个工作成员平台')
  const fallback = c?.defaults.platform ?? pool[0] ?? firstDetected(r.state, r.host)
  const role = (name: string): Omit<Config['roles'][string], 'fallback'> =>
    c ? rolePolicy(c, name) : { platform: fallback }
  const main = role(writing ? 'build' : 'research')
  const primary = pool[0] ?? main.swarmPlatforms?.[0] ?? main.platform
  function select(name: string, writer: boolean, index: number): Route {
    const control = name === 'coordinator' || name === 'verifier'
    const policy = role(name === 'verifier' ? 'review' : writer ? 'build' : 'research')
    const list = pool.length ? pool : policy.swarmPlatforms
    // Manual teams list readers before writers. Only the CLI pool spans both roles.
    const position = index + (pool.length && writer ? (opts.worker?.length ?? 0) : 0)
    let provider =
      named.get(name) ?? (!control && list?.length ? list[position % list.length] : policy.platform)
    // Planning and review inherit the host by default. Inside Claude Code
    // follow the external team instead, but never override an explicit choice.
    if (control && provider === 'claude' && !named.has(name) && insideClaude(r.host) &&
        primary && primary !== 'auto' && !c?.roles[name === 'verifier' ? 'review' : 'research']?.platform)
      provider = primary
    if (!provider || provider === 'auto') throw Error('@' + name + ' 未检测到执行平台')
    assertExternal(provider, r.host, name)
    const same = provider === policy.platform
    const model = (provider === primary && opts.model) || (same && policy.model) || undefined
    const effort = (provider === primary && opts.effort) || (same && policy.effort) || undefined
    if (c?.guards.requireModel && !model) throw Error('@' + name + ' 请按角色指定模型')
    return { provider, model, effort }
  }
  function flags(name: string, index: number) {
    const { provider, model, effort } = select(name, true, index)
    return [
      '--platform',
      provider,
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ]
  }
  function check(names: string[]) {
    for (const name of named.keys())
      if (!names.includes(name)) throw Error('平台指定的成员不存在 @' + name)
  }
  // An explicit coordinator must still plan. A fast, isolated assignment
  // may skip planning only if it preserves every other named participant.
  // The normal team check, route selection and adapter checks still follow.
  function permitsDirect(workers: readonly {name: string}[], restrictedFast: boolean) {
    if (!named.size) return true
    if (!restrictedFast || named.has('coordinator')) return false
    for (const name of named.keys())
      if (name !== 'verifier' && !workers.some(worker => worker.name === name)) return false
    return true
  }
  function launch(route: Route, readOnly: boolean, output: string, schema?: string, root = r.root) {
    const { provider, model, effort } = route
    const [exe, ...prefix] = executable(provider, r.state)
    const args = parameters(provider, r.state, {
      root,
      output,
      model,
      effort,
      readOnly,
      schema,
      autoApproval: !readOnly && c?.providers.codex.autoApproval === true,
      agyMode: c?.providers.agy.mode,
    })
    const sandbox = windowsSandbox(provider, !!opts['windows-mxc'])
    return { exe, argv: [...prefix, ...args, ...startup(provider, exe, prefix), ...sandbox] }
  }
  function capacity(provider: string) {
    const limit = c?.providers[provider]?.limit
    if (!limit) return 6
    const free = limit - jobs(r).filter((j) => j.provider === provider && active(j)).length
    if (free < 1) throw Error(provider + ' 并发已满')
    return free
  }
  return { select, flags, check, permitsDirect, launch, capacity }
}

// Text adapters write their final answer to stdout. Accept a single JSON
// document, optionally fenced. Do not mine arbitrary logs for a success flag.
export function decodeReply(stdout: string, name: string, provider: string, structured = false) {
  const raw = stripVTControlCharacters(stdout).trim()
  const fenced = raw.match(/^```(?:json)?\s*\n([\s\S]*?)\n\s*```$/i)
  try {
    const result = JSON.parse(fenced?.[1] ?? raw)
    const envelope = !structured && provider === 'agy'
    if (envelope && result.status !== 'SUCCESS') throw Error()
    const doc = envelope ? result.structured_output : result
    if (name === 'coordinator') {
      if (!Array.isArray(doc.workers)) throw Error()
    } else if (
      typeof doc.message !== 'string' ||
      !doc.message.trim() ||
      typeof doc.blocked !== 'boolean' ||
      !Array.isArray(doc.to) ||
      doc.to.some((n: unknown) => typeof n !== 'string') ||
      (doc.intent !== undefined && !intents.includes(doc.intent)) ||
      (doc.replyTo != null && (!Number.isSafeInteger(doc.replyTo) || doc.replyTo <= 0))
    )
      throw Error()
    else doc.message = safeMessage(doc.message)
    return JSON.stringify(doc)
  } catch {
    throw Error('@' + name + ' (' + provider + ') 未返回有效的 Swarm JSON 回执')
  }
}
