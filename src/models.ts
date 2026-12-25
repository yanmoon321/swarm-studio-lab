import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createInterface } from 'node:readline'
import { Readable, Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { adapter, builtin, executable, registered, validName, validateAdapter } from './providers.js'
import { stopTree } from './runtime.js'
import type { Repo } from './workspace.js'

type Model = { id: string; name?: string; efforts?: string[] }
type CodexPage = {
  data: {
    model: string
    id: string
    isDefault?: boolean
    displayName?: string
    defaultReasoningEffort?: string
    supportedReasoningEfforts?: { reasoningEffort: string }[]
  }[]
  nextCursor?: string | null
}
type Details = { model?: string; effort?: string; models: Model[]; efforts?: string[]; source: string }
type Child = ChildProcessByStdio<Writable, Readable, null>
type Command = string[]

// Probes run only for a model question. Do not pass them tasks or forward raw config, stderr or credentials.
async function probe<T>(cwd: string, [exe, ...args]: Command, read: (child: Child) => Promise<T>) {
  const child = spawn(exe, args, {
    cwd,
    env: { ...process.env, NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  child.stdin.on('error', () => {})
  let timer: NodeJS.Timeout | undefined
  try {
    const failure = new Promise<never>((_, reject) => {
      child.once('error', reject)
      timer = setTimeout(() => reject(Error('timeout')), 15000)
    })
    return await Promise.race([failure, read(child)])
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const fallback = setTimeout(() => {
        if (child.pid && child.exitCode === null && child.signalCode === null) stopTree(child.pid)
      }, 500)
      child.once('close', () => clearTimeout(fallback))
    }
  }
}

async function output(cwd: string, cmd: Command) {
  return probe(cwd, cmd, async (child) => {
    const status = new Promise<number | null>((resolve) => child.once('close', resolve))
    child.stdin.end()
    let out = ''
    for await (const bytes of child.stdout.setEncoding('utf8')) out += bytes
    if ((await status) !== 0) throw Error('unavailable')
    return stripVTControlCharacters(out).trim()
  })
}

async function codex(cwd: string, cmd: Command) {
  return probe(cwd, [...cmd, 'app-server'], async ({ stdin, stdout }) => {
    const lines = createInterface({ input: stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    let next = 0
    const send = (packet: object) => stdin.write(JSON.stringify(packet) + '\n')
    async function request(method: string, params: object) {
      const id = ++next
      send({ method, params, id })
      while (true) {
        const { done, value } = await lines.next()
        if (done) throw Error('closed')
        const msg = JSON.parse(value)
        if (msg.id !== id) continue
        if (msg.error) throw Error('unsupported')
        return msg.result
      }
    }
    await request('initialize', { clientInfo: { name: 'agent-workflow', version: '1' } })
    send({ method: 'initialized', params: {} })
    const result: Details = { source: 'codex app-server', models: [] }
    const config = (await request('config/read', { cwd }).catch(() => null))?.config
    result.model = config?.model || undefined
    result.effort = config?.model_reasoning_effort || undefined
    let cursor: string | null = null
    do {
      const page: CodexPage | null = await request('model/list', { cursor, includeHidden: false }).catch(
        () => null,
      )
      if (!page) break
      for (const m of page.data) {
        const id = m.model || m.id
        result.models.push({
          id,
          name: m.displayName,
          efforts: m.supportedReasoningEfforts?.map((x: { reasoningEffort: string }) => x.reasoningEffort),
        })
        if (!result.model && m.isDefault) result.model = id
        if (!result.effort && result.model === id) result.effort = m.defaultReasoningEffort
      }
      cursor = page.nextCursor ?? null
    } while (cursor)
    return result
  })
}

// One ACP wire implementation for model discovery and execution. No client
// file, terminal, MCP or permission capability is advertised in either use.
type Notification = import('@agentclientprotocol/sdk').SessionNotification
export async function openAcp(io: Pick<Child,'stdin'|'stdout'>,
  hooks?: {update:(n:Notification)=>void; denied:()=>void}) {
  const { client, methods, ndJsonStream, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk')
  const stream = ndJsonStream(Writable.toWeb(io.stdin), Readable.toWeb(io.stdout) as ReadableStream<Uint8Array>)
  const app = client({ name: 'agent-workflow' })
    .onRequest(methods.client.session.requestPermission,() => {
      hooks?.denied()
      return {outcome:{outcome:'cancelled'}}
    })
    .onRequest('*',() => {
      hooks?.denied()
      throw Error('未授权的 ACP 客户端请求')
    })
    .onNotification(methods.client.session.update,({params})=>{ hooks?.update(params) })
  // The host owns the lifetime of tools between ACP requests. connectWith
  // races its entire callback against EOF, including unrelated host work.
  const connection = app.connect(stream)
  try {
    const init = await connection.agent.request(methods.agent.initialize,{
      protocolVersion:PROTOCOL_VERSION,
      clientCapabilities:{},
    })
    if (init.protocolVersion !== PROTOCOL_VERSION) throw Error('ACP 协议版本不兼容')
    return {connection,init,methods}
  } catch (err) {
    connection.close()
    throw err
  }
}

async function withAcp<T>(io: Pick<Child,'stdin'|'stdout'>,
  run:(ctx:import('@agentclientprotocol/sdk').ClientContext,init:import('@agentclientprotocol/sdk').InitializeResponse,
    methods:typeof import('@agentclientprotocol/sdk').methods)=>Promise<T>) {
  const {connection,init,methods}=await openAcp(io)
  try { return await run(connection.agent,init,methods) }
  finally { connection.close() }
}

// Only explicit, locally registered bridges can provide ACP for a text
// adapter. They do not replace that CLI's normal launch or model discovery.
export function acpCommand(state:string, provider:string, discovery?:string[]) {
  const cli=builtin(provider)
  if (!discovery && cli?.prompt !== undefined) {
    const selected=Object.entries(registered(state)).filter(([,a])=>a?.swarmAcpFor===provider)
    if (selected.length>1) throw Error('同一执行平台不能绑定多个 ACP 通道')
    if (selected.length) {
      const [name,spec]=selected[0]
      if (!validName(name) || builtin(name) || name==='generic') throw Error('无效的本机 ACP 通道')
      const local=validateAdapter(spec)
      if (!local.acpArgs) throw Error('缺少 ACP 启动参数')
      return [local.executable,...local.acpArgs]
    }
  }
  if (cli) return cli.acpArgs && [...(discovery??executable(provider,state)),...cli.acpArgs]
  const local=adapter(state,provider)
  return local.acpArgs && [local.executable,...local.acpArgs]
}

async function acp(cwd: string, cmd: Command): Promise<Details> {
  return probe(cwd,cmd,io=>withAcp(io,async (ctx,init,methods)=>{
      const session = await ctx.request(methods.agent.session.new, { cwd, mcpServers: [] })
      const result: Details = { source: 'ACP', models: [] }
      for (const field of session.configOptions ?? []) {
        if (field.type !== 'select') continue
        const options = field.options.flatMap((o) => ('options' in o ? o.options : [o]))
        if (field.category === 'model' || field.id === 'model') {
          result.model = field.currentValue
          result.models = options.map((o) => ({ id: o.value, name: o.name }))
        } else if (field.category === 'thought_level' || /effort|thinking[_-]?level/i.test(field.id)) {
          result.effort = field.currentValue
          result.efforts = options.map((o) => o.value)
        }
      }
      // Older implementations expose the original session model state.
      const legacy = (
        session as {
          models?: { currentModelId: string; availableModels: { modelId: string; name: string }[] }
        }
      ).models
      if (!result.models.length && legacy?.availableModels) {
        result.model ??= legacy.currentModelId
        result.models = legacy.availableModels.map((m) => ({ id: m.modelId, name: m.name }))
      }
      if (init.agentCapabilities?.sessionCapabilities?.close)
        await ctx.request(methods.agent.session.close, { sessionId: session.sessionId }).catch(() => {})
      return result
  }))
}

function settings(file: string) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}
function claude(cwd: string): Details {
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
  const cfg = {
    ...settings(path.join(home, 'settings.json')),
    ...settings(path.join(cwd, '.claude', 'settings.json')),
    ...settings(path.join(cwd, '.claude', 'settings.local.json')),
  }
  return {
    source: 'Claude Code settings',
    model: process.env.ANTHROPIC_MODEL || cfg.model,
    effort:
      process.env.CLAUDE_CODE_EFFORT_LEVEL ||
      cfg.modelSettings?.[process.env.ANTHROPIC_MODEL || cfg.model]?.effortLevel ||
      cfg.effortLevel,
    models: [],
  }
}

function agyLine(line: string): Model[] {
  const [id, name] = line.trim().split(/\t+/)
  return id && name ? [{ id, name }] : []
}
async function query(r: Repo, provider: string): Promise<Details> {
  const cmd = executable(provider, r.state)
  const run = (...args: string[]) => output(r.root, [...cmd, ...args])
  if (provider === 'codex') return codex(r.root, cmd)
  if (provider === 'agy') {
    const [current, list] = await Promise.all([
      run('--print', '/model', '--output-format', 'json').catch(() => ''),
      run('models').catch(() => ''),
    ])
    let data
    try {
      const report = JSON.parse(current)
      data = report.command?.data ?? { id: agyLine(report.response ?? '')[0]?.id }
    } catch {
      data = { id: agyLine(current)[0]?.id }
    }
    return {
      source: 'agy /model + models',
      model: data.id,
      effort: data.effort,
      models: list.split(/\r?\n/).flatMap(agyLine),
    }
  }
  if (provider === 'claude') return claude(r.root)
  if (provider === 'kiro') {
    const list = JSON.parse(await run('chat', '--list-models', '--format', 'json'))
    const cfg = settings(path.join(os.homedir(), '.kiro', 'settings', 'cli.json'))
    return {
      source: 'kiro-cli chat --list-models',
      model: list.current_model ?? list.default_model ?? cfg['chat.defaultModel'],
      models: list.models.map((m: { model_id: string; name?: string }) => ({ id: m.model_id, name: m.name })),
    }
  }
  if (provider === 'cursor') {
    const result: Details = { source: 'agent models', models: [] }
    for (const line of (await run('models')).split(/\r?\n/)) {
      const m = /^\s*(\*?)\s*([\w./:-]+)\s+[-–—]\s+(.+)$/.exec(line)
      if (!m) continue
      result.models.push({ id: m[2], name: m[3] })
      if (m[1] || /\bcurrent\b/i.test(m[3])) result.model = m[2]
    }
    return result
  }
  // A custom adapter's acpArgs replace its dispatch arguments.
  const bridge = acpCommand(r.state,provider,cmd)
  if (!bridge) return { source: 'executor', models: [] }
  const result = await acp(r.root,bridge).catch(() => undefined)
  if (provider === 'opencode' && !result?.models.length) {
    const list = await run('models').catch(() => '')
    if (list)
      return {
        ...result,
        source: 'opencode models',
        models: list
          .split(/\r?\n/)
          .filter((id) => /^[^\s/]+\/\S+$/.test(id))
          .map((id) => ({ id })),
      }
  }
  if (!result) throw Error('unavailable')
  return result
}

export async function discover(r: Repo, provider: string) {
  const result: Details = await query(r, provider).catch(() => ({ source: 'unavailable', models: [] }))
  const clean = (s: unknown) => (typeof s === 'string' && s.trim() ? s : null)
  return {
    source: result.source,
    model: clean(result.model),
    effort: clean(result.effort),
    models: result.models.filter((m) => clean(m.id)),
    efforts: result.efforts,
  }
}
