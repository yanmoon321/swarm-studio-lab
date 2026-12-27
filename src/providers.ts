import { z } from 'zod'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
export type Provider = string

// Only local registrations can supply a command. Shared settings select an ID.
const argv = z.array(z.string())
const adapterSchema = z.looseObject({
  executable: z.string(),
  args: argv,
  readOnlyArgs: argv.optional(),
  modelArgs: argv.optional(),
  effortArgs: argv.optional(),
  acpArgs: argv.optional(),
  swarmAcpFor: z.string().optional(),
})
export type Adapter = z.infer<typeof adapterSchema>
type Cli = {
  commands: string[]
  args: string[]
  readOnlyArgs: string[]
  modelArgs: string[]
  effortArgs?: string[]
  prompt?: string
  acpArgs?: string[]
}

const modelArgs = ['--model', '{value}']
const effortArgs = ['--effort', '{value}']
const plan = ['--approval-mode', 'plan']
const text = ['--output-format', 'text']
const geminiReview = fileURLToPath(new URL('../templates/gemini-review.toml', import.meta.url))
const acpArgs = ['--acp']
const registry: Record<string, Cli> = {
  // Codex and agy also need job-specific sandbox, mode and report parameters.
  codex: {
    commands: ['codex'],
    args: [],
    readOnlyArgs: [],
    modelArgs: ['-m', '{value}'],
    effortArgs: ['-c', 'model_reasoning_effort={value}'],
  },
  agy: {
    commands: ['agy'],
    args: text,
    readOnlyArgs: ['--mode', 'plan'],
    modelArgs,
    effortArgs,
    prompt: '-p',
  },
  claude: {
    commands: ['claude'],
    args: text,
    readOnlyArgs: ['--permission-mode', 'plan'],
    modelArgs,
    effortArgs,
    prompt: '-p',
  },
  gemini: {
    commands: ['gemini'],
    args: text,
    readOnlyArgs: [...plan, '--admin-policy', geminiReview],
    modelArgs,
    prompt: '-p',
    acpArgs,
  },
  opencode: {
    commands: ['opencode'],
    args: ['run'],
    readOnlyArgs: ['--agent', 'plan'],
    modelArgs,
    prompt: '',
    acpArgs: ['acp'],
  },
  copilot: {
    commands: ['copilot'],
    args: ['--silent'],
    readOnlyArgs: ['--available-tools=view,grep,glob'],
    modelArgs,
    effortArgs,
    prompt: '-p',
    acpArgs: ['--acp', '--stdio'],
  },
  kiro: {
    commands: ['kiro-cli'],
    args: ['chat', '--no-interactive'],
    readOnlyArgs: [],
    modelArgs,
    effortArgs,
  },
  cursor: {
    commands: ['cursor-agent', 'agent'],
    args: text,
    readOnlyArgs: ['--mode', 'ask'],
    modelArgs,
    prompt: '--print',
  },
  qwen: { commands: ['qwen'], args: text, readOnlyArgs: plan, modelArgs, prompt: '-p', acpArgs },
}

export function builtin(id: string) {
  return Object.hasOwn(registry, id) ? registry[id] : undefined
}
export function validName(name: string) {
  return /^[a-z][a-z0-9_-]*$/.test(name) && !['auto', 'gpt', 'constructor', 'prototype'].includes(name)
}
export function registered(state: string): Record<string, Adapter> {
  const f = path.join(state, 'executors.json')
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {}
}
export function providerNames(state: string) {
  // Preserve the selection order of existing 2.2 installations.
  return [
    ...new Set([
      'codex',
      'agy',
      'generic',
      ...Object.keys(registry),
      ...Object.keys(registered(state)).filter(validName),
    ]),
  ]
}
export function adapter(state: string, id = 'generic'): Adapter {
  if (id === 'generic') {
    const f = path.join(state, 'executor.json')
    if (fs.existsSync(f)) return validateAdapter(JSON.parse(fs.readFileSync(f, 'utf8')))
  } else {
    const all = registered(state)
    if (Object.hasOwn(all, id)) return validateAdapter(all[id])
  }
  throw Error('请先用 config platform 注册本机执行平台 ' + id)
}
export function validateAdapter(value: unknown): Adapter {
  const result = adapterSchema.safeParse(value)
  if (
    !result.success ||
    !path.isAbsolute(result.data.executable) ||
    !fs.statSync(result.data.executable, { throwIfNoEntry: false })?.isFile()
  )
    throw Error('自定义执行平台需要绝对路径和字符串参数数组')
  const v = result.data
  if (v.swarmAcpFor !== undefined && (!v.acpArgs || builtin(v.swarmAcpFor)?.prompt === undefined))
    throw Error('swarmAcpFor 需要 acpArgs 和已知的命令行参数平台')
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(v.executable)) {
    const resolved = shim(v.executable)
    if (!resolved) throw Error('请用实际可执行文件和参数注册本机程序')
    const [executable, ...entry] = resolved
    return { ...v, executable, args: [...entry, ...v.args], acpArgs: v.acpArgs && [...entry, ...v.acpArgs] }
  }
  return v
}
export function capabilities(provider: Provider, state: string) {
  const spec = builtin(provider) ?? adapter(state, provider)
  return {
    provider,
    readOnly: !!spec.readOnlyArgs,
    readOnlyMode: !spec.readOnlyArgs
      ? 'unsupported'
      : provider === 'codex'
        ? 'sandbox-argument'
        : !builtin(provider)
          ? 'adapter-declared'
          : spec.readOnlyArgs.length
            ? 'cli-arguments'
            : 'workspace-check',
    model: !!spec.modelArgs?.some((x) => x.includes('{value}')),
    effort: !!spec.effortArgs?.some((x) => x.includes('{value}')),
    modelAccess: 'unverified',
  }
}
type LaunchOptions = {
  root: string
  output: string
  schema?: string
  readOnly: boolean
  model?: string
  effort?: string
  autoApproval: boolean
  agyMode?: string
}
export function parameters(provider: Provider, state: string, options: LaunchOptions) {
  const { readOnly, model, effort } = options
  const cli = builtin(provider)
  const spec = cli ?? adapter(state, provider)
  const args = [...(cli?.args ?? [])]
  if (provider === 'codex') {
    args.push(
      'exec',
      '--ephemeral',
      ...(!readOnly && options.autoApproval
        ? ['--approve-for-me']
        : ['-s', readOnly ? 'read-only' : 'workspace-write']),
      '-C',
      options.root,
      '-o',
      options.output,
    )
  } else if (provider === 'agy') {
    if (options.schema) args.splice(0, args.length, '--output-format', 'json', '--json-schema', options.schema)
    const mode = readOnly ? 'plan' : (options.agyMode ?? 'inherit')
    args.push('--sandbox')
    if (!readOnly && mode !== 'inherit') args.push('--mode', mode)
  }
  if (readOnly) {
    if (!spec.readOnlyArgs) throw Error('未声明只读参数 readOnlyArgs')
    args.push(...spec.readOnlyArgs)
  }
  for (const [key, value] of [
    ['modelArgs', model],
    ['effortArgs', provider === 'codex' && effort ? JSON.stringify(effort) : effort],
  ] as const)
    if (value) {
      if (!spec[key]?.some((x) => x.includes('{value}'))) throw Error('执行平台不支持 ' + key)
      args.push(...spec[key]!.map((x) => x.replaceAll('{value}', () => value)))
    }
  if (cli?.prompt) args.push(cli.prompt)
  return args
}

// Keep the ordinary launch shape, including custom adapters. Select a pipe
// before launching a supported CLI, never by retrying a submitted turn.
export const argumentPromptLimit = process.platform === 'win32' ? 12000 : 30000
function pipeMode(provider: Provider, args: string[]) {
  if (args.includes('--input-format')) return
  if (provider === 'opencode') return args.includes('run') ? 'keep' : undefined
  if (provider === 'copilot') return args.includes('--silent') && args.at(-1) === '-p' ? 'omit' : undefined
  const output = args.indexOf('--output-format')
  if (output < 0 || !['text', 'json'].includes(args[output + 1])) return
  if (provider === 'cursor') return args.at(-1) === '--print' ? 'keep' : undefined
  if (args.at(-1) !== '-p') return
  if (provider === 'claude') return 'keep'
  if (provider === 'gemini' || provider === 'qwen') return 'omit'
  if (provider === 'agy') return 'events'
  return undefined
}
export function promptInput(provider: Provider, args: string[], prompt: string, forcePipe = false) {
  if (provider === 'codex') args.push('-')
  else if (builtin(provider)?.prompt !== undefined) {
    if (forcePipe || prompt.length > argumentPromptLimit) {
      const mode = pipeMode(provider, args)
      if (!mode) throw Error('任务书太长，当前平台没有可用的长输入通道')
      // Gemini and Qwen truncate piped input above 8 MiB. Use a bounded
      // transport across providers and reject before any content can be lost.
      if (Buffer.byteLength(prompt) > 8 * 1024 * 1024 || /[\0\p{Cs}]/u.test(prompt))
        throw Error('任务书太长或无法无损编码为 UTF-8')
      if (mode === 'events') {
        if (!args.includes('--sandbox')) throw Error('缺少 Antigravity 沙箱参数')
        // -p consumes an argument and is incompatible with the NDJSON reader.
        args.splice(-1, 1, '--input-format', 'stream-json')
        args[args.indexOf('--output-format') + 1] = 'stream-json'
      } else if (mode === 'omit') {
        // Gemini, Qwen and Copilot take a prompt argument after -p. Claude
        // and Cursor keep their print flag. OpenCode keeps the run command.
        args.pop()
      }
      return true
    }
    args.push(prompt)
    return false
  }
  return true
}

// Resolve npm launchers to their executable entry point. Never send prompts through cmd.exe.
function shim(file: string) {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return
  const body = fs.readFileSync(file, 'utf8')
  for (const m of body.matchAll(/"(?:%dp0%|%~dp0)[\\/]?([^"\r\n]+)"\s+%\*/gi)) {
    const entry = path.resolve(path.dirname(file), m[1])
    if (!fs.statSync(entry, { throwIfNoEntry: false })?.isFile()) continue
    if (/\.exe$/i.test(entry)) return [entry]
    if (/\.[cm]?js$/i.test(entry) || !path.extname(entry)) return [process.execPath, entry]
  }
  return undefined
}
export function executable(p: Provider, state = ''): string[] {
  const cli = builtin(p)
  if (!cli) {
    if (!state) throw Error('缺少执行平台的本机目录')
    const a = adapter(state, p)
    return [a.executable, ...a.args]
  }
  const win = process.platform === 'win32'
  for (const name of cli.commands) {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!path.isAbsolute(dir)) continue
      // VS Code's bootstrapper can open a window to install Copilot.
      if (p === 'copilot' && path.basename(dir).toLowerCase() === 'copilot-shim') continue
      const program = path.join(dir, name + (win ? '.exe' : ''))
      if (fs.statSync(program, { throwIfNoEntry: false })?.isFile()) {
        if (
          name === 'agent' &&
          !/cursor/i.test(fs.realpathSync(program)) &&
          !fs.existsSync(path.join(dir, win ? 'cursor-agent.exe' : 'cursor-agent'))
        )
          continue
        try {
          fs.accessSync(program, fs.constants.X_OK)
          return [program]
        } catch {}
      }
      if (win) {
        const cmd = shim(path.join(dir, name + '.cmd'))
        if (cmd && (name !== 'agent' || /cursor/i.test(cmd.join(' ')))) return cmd
        if (name === 'codex' && fs.existsSync(path.join(dir, 'codex.cmd'))) {
          const entry = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
          if (fs.existsSync(entry)) return [process.execPath, entry]
        }
      }
    }
  }
  throw Error('未在 PATH 找到 ' + cli.commands.join(' 或 '))
}
function installed(p: string, state: string) {
  try {
    executable(p, state)
    return true
  } catch {
    return false
  }
}
export function firstDetected(state: string, host?: string) {
  if (host && installed(host, state)) return host
  return providerNames(state).find((p) => installed(p, state))
}
export function detected(state: string) {
  return providerNames(state).filter((p) => installed(p, state))
}
