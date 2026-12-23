import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { file, text, records, isTaskPath, type Repo } from './workspace.js'
import { rolePolicy } from './roles.js'
import { type Config } from './schema.js'
import type { Host } from './host-context.js'
import { checkTask } from './policy.js'
import { toolArguments } from './write-intent.js'

// A launch event describes this invocation only. Do not look for siblings,
// infer other launches from the filesystem or create external job records.
function readOnlyType(r: Repo, host: Host, args: any) {
  if (host === 'agy') return args.TypeName === 'research'
  if (host !== 'claude' || !['Explore', 'Plan'].includes(args.subagent_type)) return false
  // A project or user definition can override the name of a built-in.
  const name = args.subagent_type + '.md'
  return ![
    path.join(r.root, '.claude'),
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  ].some((dir) => fs.existsSync(path.join(dir, 'agents', name)))
}

const hint =
  '可写或权限未知的子代理需要独立一行“任务书：' + records.tasks + '/名称.md”。先由主会话写好任务书。'
const field = (message: string, pattern: RegExp) => [...message.matchAll(pattern)].map((m) => m[1].trim())

function verify(r: Repo, c: Config, host: Host, spec: any) {
  const prompt =
    spec?.Prompt ??
    spec?.prompt ??
    spec?.message ??
    (Array.isArray(spec?.items) ? spec.items.map((x: any) => x?.text ?? '').join('\n') : '')
  if (typeof prompt !== 'string' || !prompt.trim()) throw Error(hint)
  const tasks = field(prompt, /^[ \t]*(?:任务书|Task)[：:][ \t]*(.*)$/gim)
  const roles = field(prompt, /^[ \t]*(?:角色|Role)[：:][ \t]*(.*)$/gim)
  const readOnly = readOnlyType(r, host, spec)
  if (roles.length > 1 || tasks.length > 1) throw Error('每次子任务仅指定一个角色和一份任务书。')
  const name = roles[0] ?? (readOnly ? 'research' : 'build')
  if (!Object.hasOwn(c.roles, name)) throw Error('未知角色 ' + name)
  const role = rolePolicy(c, name)
  const { platform } = role
  if (platform !== 'auto' && platform !== host)
    throw Error(name + ' 指定平台 ' + platform + '，请按角色配置使用对应 CLI。')
  if (role.readOnly && !readOnly) throw Error(name + ' 要求只读，请使用宿主明确只读的子代理或只读 CLI。')
  const model = spec.Model ?? spec.model
  const required = role.model || (c.guards.requireModel && c.preferences.nativeModel)
  if (
    (required && required !== model) ||
    (c.guards.requireModel && !model) ||
    (role.effort && role.effort !== (spec.reasoning_effort ?? spec.effort))
  )
    throw Error('请按角色指定的模型和推理档位派发；宿主无法满足时使用对应 CLI。')
  if (readOnly && !tasks.length && name === 'research') return
  const rel = (tasks[0] ?? '').replace(/^[\x60"']|[\x60"']$/g, '').replaceAll('\\', '/')
  if (!isTaskPath(rel)) throw Error(hint)
  const target = file(r.root, rel)
  if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) throw Error('未找到任务书 ' + rel)
  checkTask(r, c, text(target))
}

export function launchError(r: Repo, c: Config, host: Host, event: any): string | undefined {
  const args = toolArguments(event)
  const batch = host === 'agy' ? (args.Subagents ?? args.subagents) : undefined
  const specs = batch === undefined ? [args] : batch
  if (!Array.isArray(specs) || !specs.length) return hint
  try {
    for (const spec of specs) verify(r, c, host, spec)
  } catch (err) {
    return (err as Error).message
  }
  return undefined
}
