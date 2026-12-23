import * as fs from 'node:fs'
import * as path from 'node:path'
import { file, hash, json, meta, parse, save, text, templates, type Repo } from './workspace.js'

import { files, type Host } from './host-context.js'

export const toolNames = [
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'apply_patch',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_file',
  'replace',
  'edit_file',
  'create_file',
  'delete_file',
  'create',
  'edit',
  'write',
  'str_replace_editor',
  'fs_write',
  'fsWrite',
  'multi_edit',
  'patch',
  'multiedit',
]
export const shells = [
  'Bash',
  'bash',
  'shell',
  'Shell',
  'shell_command',
  'run_command',
  'run_shell_command',
  'exec_command',
  'PowerShell',
  'powershell',
]
const oldMatcher = '^(' + toolNames.join('|') + ')$'
const fileMatcher = '^(' + [...toolNames, ...shells].join('|') + ')$'
export function launchTools(host: Host) {
  switch (host) {
    case 'agy':
      return ['invoke_subagent']
    case 'codex':
      return ['spawn_agent', 'Agent']
    case 'claude':
      return ['Agent', 'Task']
    default:
      return []
  }
}
const events = ['PreCompact', 'UserPromptSubmit', 'Stop', 'SubagentStart', 'PreToolUse', 'SessionStart']
const cmd = 'agent-workflow hook'
const legacyMatcher = '^(Agent|spawn_agent|send_input|SendMessage)$'
const toolMatcher = (tools: string[]) =>
  '^(' +
  [...new Set(['Agent', 'spawn_agent', 'send_input', 'SendMessage', ...toolNames, ...shells, ...tools])].join(
    '|',
  ) +
  ')$'
const group = (key: string, matcher = legacyMatcher) => ({
  ...(key === 'PreToolUse' ? { matcher } : {}),
  hooks: [{ type: 'command', command: cmd, timeout: 15 }],
})

const tag = 'agent-workflow'
const command = (host: Host) => 'agent-workflow hook --host ' + host
const pair = (host: Host, filter?: string) => {
  const matcher = filter ?? '^(' + [...toolNames, ...shells, ...launchTools(host)].join('|') + ')$'
  const cmd = command(host)
  const action = { type: 'command', command: cmd }
  if (host === 'agy')
    return {
      SessionStart: [action],
      PreToolUse: [{ matcher, hooks: [action] }],
    }
  if (host === 'kiro')
    return [
      { name: tag + '-session', trigger: 'SessionStart', action: { ...action, command: cmd + ' --start' } },
      { name: tag + '-tools', trigger: 'PreToolUse', action: { ...action, command: cmd + ' --tool' } },
    ]
  if (host === 'copilot' || host === 'cursor') {
    const native = (flag: string) =>
      host === 'cursor'
        ? { command: cmd + flag }
        : { type: 'command', bash: cmd + flag, powershell: cmd + flag }
    return { sessionStart: [native(' --start')], preToolUse: [native(' --tool')] }
  }
  return {
    SessionStart: [{ hooks: [action] }],
    [host === 'gemini' ? 'BeforeTool' : 'PreToolUse']: [{ matcher, hooks: [action] }],
  }
}
function dedicated(h: Host) {
  if (h === 'opencode') return text(path.join(templates, 'opencode.js'))
  if (h === 'kiro') return json({ version: 'v1', hooks: pair(h) })
  if (h === 'copilot') return json({ version: 1, hooks: pair(h) })
  return undefined
}
const receipt = (r: Repo, h: Host) => path.join(r.state, 'hosts', hash(r.root) + '-' + h + '.json')
export function observed(r: Repo, h: Host) {
  const dst = file(r.root, files[h])
  if (fs.existsSync(dst)) save(receipt(r, h), json({ at: new Date().toISOString(), digest: hash(text(dst)) }))
}
type Owned = {
  created: boolean
  added: string[]
  newHooks: boolean
  newVersion: boolean
  managed?: Record<string, string>
}
export const manifest = meta + '/install.json'
export type Plan = {
  hosts?: Partial<Record<Host, Owned>>
  version: number
  assets: Record<string, string>
  hooks: string[]
  git: boolean
  agents: boolean
  createdAgents: boolean
  createdHooks: boolean
  full?: boolean
  codex?: boolean
  matcher?: string
}
function read(r: Repo, h: Host) {
  const fname = files[h],
    dst = file(r.root, fname)
  const source = fs.existsSync(dst) ? text(dst) : undefined
  const full = dedicated(h)
  if (full)
    return {
      dst,
      source,
      full,
      state:
        source === undefined
          ? 'missing'
          : source.replace(/\r\n/g, '\n') === full
            ? 'installed'
            : 'customized',
    }
  const obj = source === undefined ? {} : JSON.parse(source)
  const key = h === 'agy' ? tag : 'hooks'
  const group = obj?.[key] ?? {}
  const dict = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x)
  if (!dict(obj) || (Object.hasOwn(obj, key) && !dict(obj[key]))) throw Error('格式冲突 ' + fname)
  const wanted = pair(h) as Record<string, unknown[]>
  const missing: string[] = []
  let state = 'installed'
  if (h === 'cursor' && obj.version !== undefined && obj.version !== 1) state = 'customized'
  for (const [ev, items] of Object.entries(wanted)) {
    const list = group[ev] ?? []
    if (!Array.isArray(list)) throw Error('格式冲突 ' + fname)
    const ours = list.filter((x: unknown) => JSON.stringify(x)?.includes(command(h)))
    if (ours.some((x: any) => x?.enabled === false || x?.hooks?.some?.((a: any) => a.enabled === false)))
      state = 'disabled'
    if (!ours.length) missing.push(ev)
    else if (state !== 'disabled' && !ours.some((x: unknown) => json(x) === json(items[0])))
      state = 'customized'
  }
  if (state === 'installed' && missing.length) state = 'missing'
  if (
    obj.disableAllHooks ||
    obj.hooksConfig?.enabled === false ||
    obj.enabled === false ||
    group.enabled === false ||
    group.disabled === true ||
    (Array.isArray(group.disabled) && group.disabled.some((v: unknown) => String(v).includes(tag)))
  )
    state = 'disabled'
  return { dst, source, obj, group, key, wanted, missing, state }
}
// Confirmation and document hooks are installed only by --codex-hooks.
function legacyGroups(hooks: any, event: string) {
  return (hooks?.[event] ?? []).filter(
    (g: any) => g.enabled !== false && g.hooks?.some((a: any) => a.command === cmd && a.enabled !== false),
  )
}

export function codexDiagnostics(r: Repo, confirmTools: string[]) {
  const m = file(r.root, manifest)
  const plan: Partial<Plan> = fs.existsSync(m) ? parse(m) : {}
  const status = hostStatus(r, 'codex')
  const issues: string[] = []
  const { group: hooks } = read(r, 'codex')
  const extended = plan.codex || events.some((name) => legacyGroups(hooks, name).length)
  if (extended)
    for (const name of events) if (!legacyGroups(hooks, name).length) issues.push('缺少 Hook ' + name)
  if (status.state === 'disabled' || status.state === 'customized')
    issues.push('请核对 Codex 钩子 ' + status.state)
  for (const tool of confirmTools)
    if (!legacyGroups(hooks, 'PreToolUse').some((g: any) => !g.matcher || new RegExp(g.matcher).test(tool)))
      issues.push('请执行 update --codex-hooks 以注册工具 ' + tool)
  return { configured: status.state === 'installed', issues }
}

export function hostStatus(r: Repo, h: Host) {
  try {
    const m = file(r.root, manifest)
    const plan: Partial<Plan> = fs.existsSync(m) ? parse(m) : {}
    const data = read(r, h)
    let state = data.state
    if (h === 'codex' && data.source && state !== 'disabled') {
      const hooks = data.group
      if (
        ['SessionStart', 'PreToolUse'].some((k) =>
          hooks[k]?.some((g: any) =>
            g.hooks?.some(
              (a: any) => a.command === 'agent-workflow hook' && (a.enabled === false || g.enabled === false),
            ),
          ),
        )
      )
        state = 'disabled'
      if (state !== 'disabled' && ['SessionStart', 'PreToolUse'].every((k) => legacyGroups(hooks, k).length))
        state = 'installed'
    }
    if (state === 'missing' && (plan.hosts?.[h] || (h === 'codex' && plan.codex))) state = 'customized'
    const rec = receipt(r, h)
    const last = state === 'installed' && fs.existsSync(rec) ? parse(rec) : undefined
    return {
      id: h,
      path: files[h],
      state,
      ...(last && last.digest === hash(data.source!) ? { lastSessionStart: last.at } : {}),
      ...(state === 'missing' ? { nextCommand: 'agent-workflow ensure --host ' + h } : {}),
    }
  } catch (e) {
    return { id: h, path: files[h], state: 'customized', message: (e as Error).message }
  }
}

// 2.4.3 sent only a tool name. Upgrade the exact owned plugin without replacing customizations.
const oldOpenCode = '789851fb8b09d07cd11d0acb7617ea4b24992d05dc62f05bfb35d57379123bd8'
// Only edit owned entries. User settings, other products' hooks and disabled entries survive.
export function syncHost(r: Repo, h: Host, plan: Plan, remove = false) {
  const owned = plan.hosts?.[h]
  if (remove && !owned) return
  if (owned?.created && (h === 'opencode' || h === 'kiro')) {
    const old = file(r.root, files[h])
    const former =
      h === 'kiro'
        ? [hash(json({ version: 'v1', hooks: pair(h, oldMatcher) }))]
        : [
            oldOpenCode,
            '2567beb9aa7abc5137d38141802dfd197175dd93935ad0ddee00bed32253f585',
            'c01ab679249bf182645092038091cdaba4f6d84cb58fa42bdb0e634ab348ce76',
          ]
    if (fs.existsSync(old) && former.includes(hash(text(old).replace(/\r\n/g, '\n')))) {
      if (remove) fs.unlinkSync(old)
      else save(old, dedicated(h)!)
      fs.rmSync(receipt(r, h), { force: true })
      return
    }
  }
  // Match the complete, previously owned entry, never a user's edited matcher.
  if (owned && !dedicated(h)) {
    const info = read(r, h)
    if (info.state === 'disabled' && !remove) return
    const historic = [oldMatcher, fileMatcher].map((m) => pair(h, m) as Record<string, unknown[]>)
    for (const ev of owned.added) {
      const list = info.group?.[ev]
      const recorded = owned.managed?.[ev]
      const pos = list?.findIndex((v: unknown) =>
        recorded ? hash(json(v)) === recorded : historic.some((prior) => json(v) === json(prior[ev]?.[0])),
      )
      if (pos >= 0) (owned.managed ??= {})[ev] = hash(json(info.wanted![ev][0]))
      if (pos >= 0 && json(list[pos]) !== json(info.wanted![ev][0])) {
        list[pos] = info.wanted![ev][0]
        save(info.dst, json(info.obj))
        fs.rmSync(receipt(r, h), { force: true })
      }
    }
  }
  if (!remove && hostStatus(r, h).state !== 'missing') return
  const { dst, source, full, group, key, obj, wanted, missing, state } = read(r, h)
  if (remove && source === undefined) return
  const info: Owned = owned ?? {
    created: source === undefined,
    added: [],
    newHooks: !!obj && !(key! in obj),
    newVersion: h === 'cursor' && obj?.version === undefined,
  }
  if (full) {
    if (remove) {
      if (state === 'installed') fs.unlinkSync(dst)
    } else save(dst, full)
  } else {
    if (remove) {
      for (const ev of info.added) {
        const list = group[ev]
        const pos = list?.findIndex((it: unknown) => json(it) === json(wanted![ev]?.[0]))
        if (pos >= 0) {
          list.splice(pos, 1)
          if (!list.length) delete group[ev]
        }
      }
      if (!Object.keys(group).length && info.newHooks) delete obj[key!]
      if (info.newVersion && obj.version === 1 && !obj.hooks) delete obj.version
      if (info.created && !Object.keys(obj).length) fs.unlinkSync(dst)
      else if (json(obj) !== json(JSON.parse(source!))) save(dst, json(obj))
    } else {
      if (info.newVersion) obj.version = 1
      obj[key!] = group
      for (const ev of missing!) {
        group[ev] = [...(group[ev] ?? []), ...wanted![ev]]
        info.added.push(ev)
        const managed = (info.managed ??= {})
        managed[ev] = hash(json(wanted![ev][0]))
      }
      save(dst, json(obj))
    }
  }
  fs.rmSync(receipt(r, h), { force: true })
  if (!remove) (plan.hosts ??= {})[h] = info
}

export function prepareCodex(r: Repo, plan: Plan, remove: boolean, enable: boolean, tools?: string[]) {
  const hooks = file(r.root, files.codex)
  const matcher = tools ? toolMatcher(tools) : plan.matcher
  plan.codex ||= enable || !!plan.hooks.length
  if (!remove && enable && plan.hosts?.codex) {
    const info = read(r, 'codex')
    for (const event of events)
      if (!Array.isArray(info.group?.[event] ?? [])) throw Error('Hook 事件格式错误 ' + event)
    syncHost(r, 'codex', plan, true)
    delete plan.hosts.codex
  }
  const current = plan.codex && fs.existsSync(hooks) ? parse(hooks) : {}
  if (!current || typeof current !== 'object' || Array.isArray(current)) throw Error('hooks.json 格式错误')
  current.hooks ??= {}
  if (typeof current.hooks !== 'object' || Array.isArray(current.hooks)) throw Error('hooks 字段应为对象')
  const original = json(current)
  for (const event of plan.codex ? events : []) {
    const arr = current.hooks[event] ?? []
    if (!Array.isArray(arr)) throw Error('Hook 事件格式错误 ' + event)
    if (event === 'PreToolUse' && plan.hooks.includes(event)) {
      const old = arr.findIndex((v: unknown) => json(v) === json(group(event, plan.matcher)))
      if (old >= 0) arr[old] = group(event, matcher)
    }
    const pos = arr.findIndex((entry: unknown) => json(entry) === json(group(event, matcher)))
    if (remove) {
      if (plan.hooks.includes(event) && pos >= 0) {
        arr.splice(pos, 1)
        if (!arr.length) delete current.hooks[event]
      }
    } else if (
      pos < 0 &&
      !arr.some((entry: { hooks?: { command: string }[] }) => entry.hooks?.some((h) => h.command === cmd))
    ) {
      current.hooks[event] = [...arr, group(event, matcher)]
      if (!plan.hooks.includes(event)) plan.hooks.push(event)
    }
  }
  plan.matcher = matcher
  return () => {
    if (json(current) !== original) {
      if (
        remove &&
        plan.createdHooks &&
        !Object.keys(current.hooks).length &&
        Object.keys(current).length === 1
      )
        fs.unlinkSync(hooks)
      else save(hooks, json(current))
    }
  }
}
