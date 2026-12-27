import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { generatedGuide } from './managed-instructions.js'
import { file, save } from './workspace.js'
import { intents } from './swarm-mail.js'
import { sandboxRun } from './swarm-sandbox.js'
import { RegisteredChecksError, variants } from './swarm-variants.js'
import { caseBuilder } from './swarm-case-builder.js'
import type { interfaces } from './swarm-interfaces.js'
import type { nativeProbe } from './swarm-native-probe.js'
import { sourcePath, sourceBundle, safeMessage, type Work } from './swarm-work.js'
import { literalExamples, missingArguments, SourceQueryError, sourcePages, sourceWindows, type Query } from './swarm-source.js'
import type { Capability } from './swarm-exchange.js'

type ExampleResult = {
  passed:boolean
  publicPassed?:boolean
  supplemental?:{passed:boolean;count?:number}
}

type Grants = {
  root: string
  opening?: {sources:ReadonlyMap<string,string>;ready:Promise<void>}
  files: readonly string[]
  owns?: readonly string[]
  newFile?: string
  work: (row: Work) => void
  mailbox?: string
  candidate?: string
  early?: boolean
  assert?: boolean
  privateDir: string
  checkRead?: () => void
  received?: (names: readonly string[]) => void
  windows?: {hints:string; planning?:boolean; attach?:(text:string,examples:string)=>void}
  inspect?: (index: number) => string
  prepareCases?: boolean
  deriveCases?: boolean
  reviewContract?: ReturnType<typeof interfaces>['review']
  validatePrepared?: ReturnType<typeof nativeProbe>['validatePrepared']
  originalView?: string
  modules?: string[]
  tested?: (rows:[string,string][],ok:boolean,examples:boolean) => void
  overlay?: (rows:[string,string][]) => {rows:[string,string][];mounts:{author:string;files:string[];digest:string}[]}
  examples?: (root:string, signal:AbortSignal) => Promise<ExampleResult>
  prepareChecks?: (rows:unknown) => () => void
  otherContracts?: () => string
  preflight?: (signal:AbortSignal) => Promise<{exits:Record<string,number>;diagnostics:string[]}>
  draft?: {
    run: (signal: AbortSignal) => Promise<unknown>
    invalidate: () => void
    busy?: () => boolean
    wait?: () => Promise<unknown> | undefined
  }
  language: 'node' | 'python'
}
const string = z.string()
const names = z.array(string.max(33))

// Only identify an omitted array wrapper. The probe must match the exact
// current schema, is never dispatched, and cannot grant access to its path.
class ListInputError extends Error {
  constructor(name: string, readonly field: 'files' | 'edits', readonly path: string) {
    super('工具参数不符合本轮约束 ' + name)
  }
}
function checkListInput(name: string, schema: z.ZodObject, args: unknown) {
  const field = name === 'read_source' ? 'files' : name === 'edit_source' ? 'edits' : undefined
  if (!field || !args || typeof args !== 'object' || Array.isArray(args) || !Object.hasOwn(args, field)) return
  const item = (args as Record<string, unknown>)[field]
  if (Array.isArray(item) || (field === 'edits' && Object.keys(args).length !== 1)) return
  const probe = { ...args, [field]: [item] }
  const checked = schema.safeParse(probe)
  if (!checked.success || !isDeepStrictEqual(checked.data, probe)) return
  const path = field === 'files' ? item : (item as {file: string}).file
  if (typeof path === 'string') throw new ListInputError(name, field, path)
}
function capability<T extends z.ZodObject>(
  name: string,
  description: string,
  schema: T,
  run: (input: z.infer<T>, signal: AbortSignal) => Promise<string>,
): Capability {
  const inputSchema = z.toJSONSchema(schema, { target: 'draft-7' })
  delete inputSchema.$schema
  return {
    name,
    description,
    inputSchema,
    async invoke(args, signal) {
      signal.throwIfAborted()
      const parsed = schema.safeParse(args)
      if (!parsed.success) checkListInput(name, schema, args)
      if (!parsed.success || !isDeepStrictEqual(args, parsed.data)) throw Error('工具参数不符合本轮约束 ' + name)
      return run(parsed.data, signal)
    },
  }
}
async function channel(url: string, name: string, args: unknown, signal: AbortSignal) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/(?:candidate\/)?[a-f0-9-]{36}$/.test(url)) throw Error('本轮通道无效')
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    signal,
    redirect: 'error',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  if (!response.ok) throw Error('本轮受限通道已关闭')
  const { result } = (await response.json()) as {
    result?: { content?: { text: string; type: string }[]; isError?: boolean }
  }
  const rows = result?.content
  if (!rows?.length || rows.some((row) => row.type !== 'text' || typeof row.text !== 'string'))
    throw Error('受限通道缺少回执')
  if (result?.isError) throw Error('本轮受限通道拒绝操作 ' + name)
  return rows.map((row) => row.text).join('\n')
}

// Isolated threads cannot load repository instructions on their own. Permit
// only the stock root guide. Custom/nested instructions need the regular CLI.
export function checkToolScope(root: string, files: readonly string[]) {
  const dirs = new Set(['.'])
  if (!files.length) throw Error('受限工具需要明确的源码清单')
  for (const name of files) {
    if (!sourcePath(name)) throw Error('受限工具需要明确的源码文件')
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) dirs.add(dir)
  }
  for (const dir of dirs)
    for (const name of ['AGENTS.md', 'AGENTS.override.md', '.codex']) {
      const target = file(root, path.posix.join(dir, name))
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      if (!stat) continue
      if (
        dir === '.' &&
        name === 'AGENTS.md' &&
        stat.isFile() &&
        stat.nlink === 1 &&
        stat.size < 16384 &&
        fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n') === generatedGuide
      )
        continue
      throw Error('存在自定义项目指引或配置，请使用标准执行通道')
    }
}

// A path manifest proves write scope, not source delivery. A large candidate
// can exceed the bounded inline packet. In that case require every changed
// source via a post-merge read. Invocation, completion and unchanged read-only
// snapshot are still checked by the transport and the caller before approval.
export function reviewInventory(requireDelivery=false) {
  const missing = new Set<string>()
  let bound = false
  let delivered = !requireDelivery
  return {
    bind(names: readonly string[], inline?: string) {
      if (bound) throw Error('本次验收已绑定候选')
      bound = true
      const attached = new Set<string>()
      if (inline) {
        const {changed} = JSON.parse(inline)
        for (const row of changed)
          if (Array.isArray(row) && row.length === 3 && row.every(x => typeof x === 'string'))
            attached.add(row[0])
      }
      for (const name of names) if (!attached.has(name)) missing.add(name)
      return [...missing]
    },
    receive(names: readonly string[]) {
      if (!bound) throw Error('尚未取得合并清单')
      for (const name of names) missing.delete(name)
    },
    pending() {
      if (!bound) throw Error('尚未取得合并清单')
      return [...missing]
    },
    requireDelivery() {
      delivered=false
    },
    confirmDelivery() {
      if (!bound || missing.size) throw Error('验收交付清单不完整')
      delivered=true
    },
    verify() {
      if (!bound || missing.size || !delivered) throw Error('缺少合并后实际变更文件的完整读取凭据')
    },
  }
}

class SelftestSelectionError extends Error {}

// At most one navigation correction and one edit/self-test correction per
// invocation. Never replay an operation or reinterpret ambiguous arguments.
export function memberCapabilities(g: Grants): Capability[] {
  let corrected = false, navigationCorrected = false
  return capabilities(g).map(tool => {
    if (tool.name !== 'edit_source' && tool.name !== 'run_selftest' && tool.name !== 'read_source') return tool
    return {...tool, async invoke(args, signal) {
      try {
        return await tool.invoke(args, signal)
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof ListInputError) {
          const read = error.field === 'files'
          if (!g.owns?.length || g.early || g.assert || g.received || g.checkRead ||
              !(read ? g.files : g.owns).includes(error.path) || (!read && g.draft?.busy?.()) ||
              (read ? navigationCorrected : corrected)) throw error
          if (read) navigationCorrected = true
          else corrected = true
          g.work({kind:'run', detail:'作者工具未执行 · ' + tool.name + ' · ' + error.field + ' 须为数组'})
          return JSON.stringify({applied:false, executed:false, reason:error.field + ' 须为数组。'})
        }
        if (tool.name === 'read_source') {
          if (navigationCorrected || !(error instanceof SourceQueryError)) throw error
          navigationCorrected = true
          g.work({kind:'run',detail:'源码定位未执行 · '+error.fields+' · '+error.message})
          return JSON.stringify({executed:false,reason:error.message,fields:error.fields,
            retry:'仅可纠正一次。files 指定一个已授权文件，另选 symbol、find 或 line 之一。仅 line 可带 count 和 column，行列从 1 开始。'})
        }
        if (corrected || !(error instanceof SelftestSelectionError || error instanceof RegisteredChecksError)) throw error
        corrected = true
        const selection=error instanceof RegisteredChecksError ? '已登记补测输入' : '脚本选择或更正'
        g.work({kind:'run',detail:'自测请求未执行 · '+tool.name+' · '+selection+' · 已提示作者重新提交'})
        return JSON.stringify({applied:false,executed:false,reason:error.message})
      }
    }}
  })
}

export function capabilities(g: Grants) {
  const { root, work } = g
  const tools: Capability[] = []
  if (g.mailbox) {
    tools.push(
      capability(
        'swarm_post',
        'Send a message to team members. Use an empty list for progress, all to broadcast.',
        z.strictObject({
          to: names.max(6),
          message: string.min(1).max(4000),
          intent: z.enum(intents).optional(),
          replyTo: z.number().int().positive().nullable().optional(),
        }),
        (args, signal) => channel(g.mailbox!, 'swarm_post', args, signal),
      ),
    )
    tools.push(
      capability(
        'swarm_read',
        'Read new messages. full for the entire board. Wait once for specific peers (2.8s) or user (30s).',
        z.strictObject({
          full: z.boolean().optional(),
          waitForUser: z.boolean().optional(),
          waitForPeers: names.min(1).max(5).optional(),
        }),
        (args, signal) => channel(g.mailbox!, 'swarm_read', args, signal),
      ),
    )
  }
  const spec = z.strictObject({
    module: g.modules ? z.enum(g.modules) : string,
    member: g.language === 'python' ? string : string.optional(),
    args: z.array(z.unknown()),
    expect: z.record(string, z.unknown()),
    keys: z.array(string).optional(),
    pure: z.boolean().optional(),
    raises: (g.language === 'python' ? z.boolean() : z.enum(['throw','reject'])).optional(),
    ...(g.language === 'python' ? {
      floatArgs:z.array(string).min(1).optional(),
      tupleArgs:z.array(z.number().int().nonnegative()).min(1).optional() } : {}),
  })
  // Never run an early plan on the candidate, share it with the developer, or accept it as
  // evidence. The verifier receives the full merge before a separate assertion
  // call can consume this private, ordered batch. Do not silently drop cases.
  const batch = z.array(spec).min(1).max(16)
  let pendingBatch: string | undefined
  if (g.deriveCases && (!g.prepareCases || g.owns?.length || g.mailbox))
    throw Error('仅预备独立验收可计算用例')
  if (g.prepareCases) {
    if (!g.assert || !g.candidate || !g.early || !g.checkRead) throw Error('缺少预备验收通道')
    if (g.deriveCases) {
      const anchors=g.reviewContract?.anchors
      const builder = caseBuilder(g.privateDir,g.language,value=>{
        const parsed=batch.safeParse(value)
        if(!parsed.success || !isDeepStrictEqual(parsed.data,value) ||
            parsed.data.some(row=>!Object.keys(row.expect).length)) return
        const error=g.reviewContract?.preflight(parsed.data) ?? g.validatePrepared?.(parsed.data)
        return error ? {error} : JSON.stringify(parsed.data)
      },anchors)
      tools.push(capability('derive_cases',
        'Before receiving the merge, define cases as an array in an empty offline '+
          (g.language==='python'?'Python 3':'Node ESM')+
          ' sandbox. Calculate expectations independently using code. No output, files or project imports. Success freezes this batch. No tests run here.'+
          (anchors?' Prefer reference:true with a synchronous oracle(...args) and inputs (array of new argument arrays). The host checks public examples separately. Optional cases append extra probes.':''),
        z.strictObject({program:string.min(1).max(32768),...(anchors?{reference:z.boolean().optional()}:{})}),async ({program,reference},signal)=>{
          const result=await builder.derive(program,signal,reference===true)
          const status=JSON.parse(result)
          if (status.conflict) work({kind:'run',detail:'参考计算冲突 · 公开示例 '+status.conflict})
          if (status.calibrated) work({kind:'run',detail:'参考计算一致 · '+status.calibrated+' 个公开示例'})
          if (status.ready) work({kind:'run',detail:'已冻结独立反例 · '+status.count+' 例'})
          return result
        }))
      tools.push(capability('swarm_candidate',
        'After derive_cases returns ready:true, wait for the complete candidate. After review, run the frozen batch with swarm_assert({}).',
        z.strictObject({}),(_,signal)=>{
          if (pendingBatch !== undefined) throw Error('不可重复领取候选')
          pendingBatch=builder.sealed()
          return channel(g.candidate!, 'swarm_candidate', {}, signal)
        }))
    } else {
      // No candidate channel is opened for an advisory. Reconfirmation
      // keeps the ordered batch and expectations, including intentional gaps.
      let retry: { original: z.infer<typeof batch>; gaps: Map<number, number> } | undefined
      let proposals=0
      tools.push(capability('swarm_candidate',
        'Submit independent cases before seeing the merge. Wait for the full candidate. After review call swarm_assert with empty arguments to execute this batch.',
        z.strictObject({ cases:batch }), async ({cases},signal) => {
          const json = JSON.stringify(cases)
          if (pendingBatch !== undefined || ++proposals>2 || Buffer.byteLength(json) > 32768)
            throw Error('重复或过大的预备样本')
          const error=g.validatePrepared?.(cases)
          if (retry) {
            const {original,gaps}=retry
            if (error || cases.length!==original.length || cases.some((c,i)=>{
              const before=original[i]
              if (isDeepStrictEqual(c,before)) return false
              return c.args.length!==gaps.get(i) || !isDeepStrictEqual(c.args.slice(0,before.args.length),before.args) ||
                !isDeepStrictEqual({...c,args:before.args},before)
            })) throw Error('只能原样确认或更正提示位置的实参，不得删换预备反例')
          } else if (error) {
            throw Error(error)
          } else if (g.originalView && g.language==='node' && !g.windows) {
            const missing=missingArguments(g.originalView,cases)
            if (missing.length) {
              retry={original:structuredClone(cases),gaps:new Map(missing.map(g=>[g.index-1,g.required]))}
              work({kind:'run',detail:'独立反例 · 冻结前核对实参数量'})
              return JSON.stringify({ready:false,executed:false,missing,
                retry:'未冻结或领取候选。原始 TS 声明的必填位置较多，按本轮需求核对。仅可重交一次完整批次，在所列例的 args 末尾补齐实参或原样确认有意少传。序号从 1 起，其他内容不变。'})
            }
          }
          pendingBatch = json
          return channel(g.candidate!, 'swarm_candidate', {}, signal)
        }))
    }
  } else if (g.early && g.candidate)
    tools.push(
      capability(
        'swarm_candidate',
        'Wait for the verified merge, latest messages and L1 results.',
        z.strictObject({}),
        (args, signal) => channel(g.candidate!, 'swarm_candidate', args, signal),
      ),
    )
  if (g.assert && g.candidate) {
    let sequence = Promise.resolve()
    tools.push(
      capability(
        'swarm_assert',
        g.prepareCases
          ? 'First call with {} to run your pending batch on the received candidate. Only then supply cases to run additional batches.'
          : 'Test an ordered batch of new independent cases against the merged modules, in a read-only offline sandbox.',
        z.strictObject({ cases: g.prepareCases ? batch.optional() : batch }),
        ({ cases }, signal) => {
          // A turn may request multiple batches concurrently. Admit none before
          // receipt, then preserve their order on the one-at-a-time probe.
          g.checkRead?.()
          const json = cases ? JSON.stringify(cases) : pendingBatch
          if (!json || (pendingBatch && cases) || (g.prepareCases && pendingBatch === undefined))
            throw Error('首次实测须执行原预备批次，后续调用须补充新样本')
          if (pendingBatch) pendingBatch = ''
          const result = sequence.then(() => channel(g.candidate!, 'swarm_assert', {json}, signal))
          sequence = result.then(
            () => {},
            () => {},
          )
          return result
        },
      ),
    )
  }
  if (g.inspect) {
    if (!g.prepareCases || !g.early || !g.assert || g.owns?.length || !g.checkRead)
      throw Error('仅预备验收者可核对本轮私有样本')
    tools.push(capability('inspect_case',
      'Inspect original positional args and matched fields of a successful swarm_assert case by its one-based index. This does not run a test or count as evidence.',
      z.strictObject({index:z.number().int().min(1).max(256)}),
      async ({index}) => {
        g.checkRead!()
        return g.inspect!(index)
      }))
  }
  const selected = new Set(g.files),
    granted = new Set(g.owns ?? [])
  if ([...granted].some((n) => !selected.has(n)) || selected.size > 12 || !selected.size)
    throw Error('缺少可复核的已授权源码视图')
  const opening=g.opening
  if (opening && (!granted.size || g.early || g.assert || g.received || g.candidate || g.newFile || g.overlay ||
      g.examples || g.checkRead || g.windows?.planning ||
      granted.size!==selected.size || granted.size!==opening.sources.size ||
      !sourceBundle('',[...granted],!!g.windows,opening.sources))) throw Error('提前开场只允许单人已授权源码')
  let creating=g.newFile
  if (creating!==undefined && (!granted.has(creating) || !sourcePath(creating) || g.early || g.assert ||
      g.received || g.candidate || g.overlay || g.examples || g.windows?.planning ||
      fs.lstatSync(file(root,creating),{throwIfNoEntry:false})))
    throw Error('仅负责该路径的作者可新建尚不存在的源码')
  if (g.prepareChecks && (!g.examples || !g.tested || g.draft || !granted.size || g.assert || g.early))
    throw Error('边界补测仅供具有公开契约的作者使用')
  if (g.otherContracts && (!g.examples || !g.prepareChecks || g.draft))
    throw Error('仅可补读已绑定的作者公开契约')
  if (g.preflight && (g.draft || g.overlay || !granted.size || g.early || g.assert))
    throw Error('仅单作者可在写后预检集成命令')
  if ((g.overlay || g.examples) && (!granted.size || g.assert || g.early))
    throw Error('仅开发者可使用上游快照或公开接口自测')
  const retrieve = (names: string[]) => {
    g.checkRead?.()
    if (!names.length || names.some((n) => !selected.has(n))) throw Error('仅可读取授权源码')
    const result = sourceBundle(root, names, !!g.windows)
    if (!result) throw Error('本轮源码已变化、过大或不宜附挂')
    return JSON.parse(result) as [string, string][]
  }
  const windows=g.windows && (granted.size || (g.windows.planning && !g.received && !g.assert && !g.early))
    ? sourceWindows(g.windows.hints,!!granted.size) : undefined
  const page=sourcePages(g.received)
  const positive=z.number().int().positive().max(524288)
  const locate=windows ? {line:positive.optional(),column:positive.optional(),count:positive.optional(),
    symbol:string.min(1).max(128).optional(),find:string.min(1).max(256).optional()} : {}
  const pages=g.windows && !windows ? {page:positive.optional()} : {}
  tools.push(
    capability(
      'read_source',
      (windows ? 'One file per lookup. Choose symbol OR literal find OR line. Only line accepts count and UTF-16 column. One-based. For ambiguous matches choose a line. '+
        (granted.size ? 'Use the returned window for editing. ' : '') :
        g.windows ? 'Read full sources. For paged results, read every page by number with one file at a time. ' : '') +
      'Read selected sources. Empty files lists available paths.' +
        (g.overlay ? ' Includes committed peer snapshots. Empty list also shows current mounts.' : ''),
      z.strictObject({ files: z.array(string).max(12), ...locate,...pages }),
      async ({ files, ...query }) => {
        g.checkRead?.()
        // A pinned input resource, never a filesystem path, edit window,
        // upstream mount or source-read receipt. Preserve the tool schema.
        if (files.includes('swarm:contracts')) {
          if (!g.otherContracts || files.length!==1 || Object.keys(query).length)
            throw Error('仅可单独补读已绑定的作者公开契约')
          const text=g.otherContracts()
          work({kind:'read',detail:'补读其余公开接口契约'})
          return text
        }
        const {page:requested,...location}=query as Query & {page?:number}
        if (Object.keys(query).length && files.length!==1) {
          if (windows && files.every(file=>selected.has(file))) throw new SourceQueryError('定位时需要明确一个文件',location)
          throw Error('定位时需要明确一个文件')
        }
        if (!files.length) {
          work({ kind: 'read', detail: '查阅已选源码' })
          if (!g.overlay) return JSON.stringify([...selected])
          const {mounts} = g.overlay([...selected].map(n => [n,'']))
          return JSON.stringify({files:[...selected],mounts})
        }
        if (creating && files.includes(creating) && files.every(n=>selected.has(n))) return JSON.stringify({absent:creating,executed:false,
          reason:'该授权文件尚未新建。请单独读取其他文件。'})
        const current = retrieve(files)
        const rows=g.overlay?.(current).rows ?? current
        if (windows) {
          const value=windows.open(rows,location)
          work({kind:'read',detail:'查阅已选源码'})
          return value
        }
        work({kind:'read',detail:'查阅已选源码'})
        const payload = JSON.stringify(rows)
        if (g.windows && (requested!==undefined || Buffer.byteLength(payload)>256*1024)) {
          if (rows.length!==1) throw Error('内容过大，请逐文件读取')
          return page(rows[0][0],rows[0][1],requested ?? 1)
        }
        g.received?.(files)
        return payload
      },
    ),
  )
  if (!granted.size) return tools
  const present=[...granted].filter(n=>n!==creating)
  const initial = opening ? new Map(present.map(n=>[n,opening.sources.get(n)!])) :
    new Map(present.length ? retrieve(present) : [])
  if (initial.size && windows && g.windows?.attach) {
    const packet=windows.open([...initial])
    g.windows.attach(packet,literalExamples([...initial],g.windows.hints,packet))
  }
  let testing = false
  let checking = false
  let savedChecks = false
  let failedPreflight: Awaited<ReturnType<NonNullable<Grants['preflight']>>> | undefined
  const source = string.min(1).max(32768)
  let lastScript: string | undefined
  function selectScript(script?: string, reuse?: boolean) {
    if (!reuse) return script
    if (script !== undefined)
      throw new SelftestSelectionError('script 与 reuse:true 互斥。请移除 reuse 和脚本更正参数，带完整 script 重新提交。')
    if (lastScript === undefined)
      throw new SelftestSelectionError('本次调用尚未执行脚本，返工不继承旧脚本。请移除 reuse 和脚本更正参数，带完整 script 重新提交。')
    return lastScript
  }
  // The draft runner already starts after each edit and overlaps decoding.
  // Keep its separate collection protocol and tool definitions intact.
  const inline = g.draft ? {} : { script: source.optional(), reuse: z.boolean().optional() }
  const extra = g.prepareChecks ? {checks:variants.optional()} : {}
  const tip = g.prepareChecks
    ? ' Optional checks extend public examples. args and expect map JSON Pointers to replacements ("" for root). Compares the full result. Omit checks to retain them. Otherwise keep all prior inputs in order.'
    : ''
  const change = z.strictObject({ file: string,
    ...(windows ? g.newFile ? {window:string.min(1).optional(),before:string.min(1).optional()} :
      {window:string.min(1),before:string.min(1)} : {before:string.optional()}),
    text: string.max(96000) })
  tools.push(
    capability(
      'edit_source',
      (g.newFile ? 'Include the assigned new file in the first edit with only file and text. For existing files: ' : '') +
      (windows ? 'Use file, window, exact unique nonempty before inside that window, and replacement text. No whole-file writes. Read again after editing.' : g.draft
        ? 'Edit assigned sources. Omit before to write the full file. Otherwise replace a unique literal. One edit per path in a batch.'
        : 'Batch assigned files once each. Replace unique before or write whole file. Optional run_selftest script or reuse:true runs after success.') + tip,
      z.strictObject({ edits: z.array(change).min(1).max(12), ...extra, ...inline }),
      async (input, signal) => {
        const { edits } = input
        const checks = 'checks' in input ? input.checks : undefined
        if (checking || testing || g.draft?.busy?.()) throw Error('自测进行中，不能改动源码')
        const names = edits.map((e) => e.file)
        if (new Set(names).size !== names.length || names.some((n) => !granted.has(n)))
          throw Error('越界或重复修改')
        if (creating && !names.includes(creating))
          return JSON.stringify({applied:false,reason:'请在首批同时新建已授权文件',file:creating})
        const script = selectScript(
          'script' in input && typeof input.script === 'string' ? input.script : undefined,
          'reuse' in input && input.reuse === true,
        )
        const install = checks === undefined ? undefined : g.prepareChecks!(checks)
        const pending = []
        for (const edit of edits) {
          const {file:name,text}=edit
          const before='before' in edit ? edit.before : undefined
          const handle='window' in edit ? edit.window : undefined
          const fresh=name===creating
          if (fresh && (before!==undefined || handle!==undefined)) throw Error('新建文件不能引用原文或片段')
          const current = fresh ? undefined : retrieve([name])[0][1]
          if (current !== initial.get(name)) throw Error('写前源码被并发修改')
          if (
            current!==undefined && !windows && before !== undefined &&
            (!before || !current.includes(before) || current.indexOf(before) !== current.lastIndexOf(before))
          )
            return JSON.stringify({ applied: false, reason: 'before 必须唯一匹配', file: name })
          if (windows && !fresh && (!before || !handle)) throw Error('需要片段编号和唯一原文')
          const body = current===undefined ? text : windows
            ? windows.replace(name,current,handle!,before!,text)
            : before === undefined ? text : current.replace(before, () => text)
          if (body===undefined) return JSON.stringify({applied:false,reason:'before 必须在片段中唯一匹配',file:name})
          if (
            !body.trim() ||
            /[\0\u001b\ufffd\p{Cs}]/u.test(body) ||
            !sourceBundle(root, [name], !!windows, new Map([[name, body]])) ||
            (!windows && Buffer.byteLength(body) > 96000) ||
            safeMessage(body) !== body.replaceAll('\r\n', '\n')
          )
            throw Error('源码内容不适合受限写入')
          pending.push({ name, body })
        }
        if (windows) {
          const existing=[...selected].filter(n=>n!==creating)
          const all=new Map(existing.length ? retrieve(existing) : [])
          for (const {name,body} of pending) all.set(name,body)
          if (!sourceBundle('',[...selected],true,all)) throw Error('修改后完整快照超限')
        }
        for (const { name, body } of pending) {
          const target = file(root, name)
          if (name===creating) {
            fs.writeFileSync(target,body,{flag:'wx',mode:0o600})
            creating=undefined
          } else {
            const st = fs.lstatSync(target)
            if (!st.isFile() || st.nlink !== 1 || retrieve([name])[0][1] !== initial.get(name))
              throw Error('写前源码已变化')
            save(target, body, st.mode & 0o777)
          }
          initial.set(name, body)
          windows?.invalidate(name)
          work({ kind: 'write', detail: '已更新负责文件', file: name })
        }
        if (install) {
          install()
          savedChecks = true
        }
        // Complete typed edits have all inputs to run their public examples.
        // Never turn a partial write or a prior script failure into a receipt.
        const fullContract = g.prepareChecks && lastScript === undefined && names.length === granted.size
        const runSelf = savedChecks || script !== undefined || fullContract
        if (g.preflight) {
          // The integration command runs in the full isolated writer tree.
          // Author scripts still get only the separate, selected snapshot.
          checking = true
          try {
            const [integration,local] = await Promise.allSettled([
              g.preflight(signal), runSelf ? selftest(signal,script) : undefined,
            ])
            signal.throwIfAborted()
            if (integration.status==='rejected') throw integration.reason
            if (local.status==='rejected') throw local.reason
            failedPreflight=Object.values(integration.value.exits).some(code=>code!==0) ? integration.value : undefined
            return JSON.stringify({applied:true,files:names,...local.value,publicTests:integration.value})
          } finally { checking = false }
        }
        if (runSelf)
          return JSON.stringify({ applied:true, files:names, ...await selftest(signal,script) })
        if (!g.draft) return JSON.stringify({ applied: true, files: names })
        testing = true
        try {
          const publicTests = await g.draft.run(signal)
          return JSON.stringify({applied:true, files:names, publicTests})
        } finally { testing = false }
      },
    ),
  )
  // Never execute submitted text on the host, or expose .git, private
  // orchestration files or ignored content through a developer test.
  const python = g.language === 'python'
  tools.push(
    capability(
      'run_selftest',
      (python ? 'Python 3' : 'Node ESM, relative .ts imports supported') +
        (g.draft
          ? ' script on the selected source snapshot only. Offline, read-only, no installed packages, use relative paths under the current directory. This does not replace independent checks.' +
            ' Send reuse:true instead of script only for a script run in this invocation. Optionally replace one unique before with after.'
          : ' on current selected files. Offline, read-only, relative paths, no packages. Independent checks still required. script or reuse:true for a script run in this invocation (optional unique before/after replacement).') +
        (g.examples ? ' Pass {} to run typed examples for your assigned modules.' : '') +
        (g.prepareChecks ? ' Reruns saved edit_source checks. Supply checks to correct expectations in order or append tests.' : '') +
        (g.draft?.wait ? ' Public checks already run after edits. Pass {} to collect their results or supply an additional script to run concurrently.' : ''),
      z.strictObject({ script: source.optional(), reuse: z.boolean().optional(),
        before: source.optional(), after: string.max(32768).optional(), ...extra }),
      async (input, signal) => {
        const { reuse, before, after } = input
        const checks = 'checks' in input ? input.checks : undefined
        if (checking || testing) throw Error('同一作者不能并发执行两个自测')
        let script = selectScript(input.script, reuse)
        if (reuse && script !== undefined) {
          if ((before === undefined) !== (after === undefined)) throw new SelftestSelectionError('更正脚本须同时提供 before 和 after，原样复跑只传 reuse:true。')
          if (before !== undefined) {
            const at = script.indexOf(before)
            if (at < 0 || at !== script.lastIndexOf(before))
              return JSON.stringify({executed:false,reason:'自测 before 必须唯一匹配'})
            script = source.parse(script.replace(before,() => after!))
          }
        } else if (before !== undefined || after !== undefined) throw new SelftestSelectionError('仅 reuse:true 复跑时允许 before 和 after。提交完整 script 时去掉这两项。')
        if (script === undefined && !g.examples) {
          const pending = g.draft?.wait?.()
          if (!pending) throw new SelftestSelectionError('还没有需要等待的写后检查。本次未执行，独立自测需要 script 或已执行脚本的 reuse:true。')
          return JSON.stringify({ publicTests:await pending })
        }
        if (checks !== undefined) {
          g.prepareChecks!(checks)()
          savedChecks = true
        }
        const result=await selftest(signal,script)
        // A passing author example does not rerun or clear integration.
        return JSON.stringify(failedPreflight ? {...result,unresolvedPreflight:failedPreflight} : result)
      },
    ),
  )
  function reportExamples(result:ExampleResult, title:string) {
    const passed = result.publicPassed ?? result.passed
    work({kind:passed?'result':'error',detail:title+' · '+(passed?'通过':'未通过')})
    const row = result.supplemental
    if (row) work({kind:row.passed?'result':'error',detail:'作者边界补测 · '+(row.passed?row.count+' 例通过':'未通过')})
  }
  async function selftest(signal:AbortSignal,script?:string) {
    if (creating) throw Error('新建文件后才能运行补测')
    if (g.prepareChecks) g.tested!([],false,false)
    const current = retrieve([...selected])
    const {rows,mounts} = g.overlay?.(current) ?? {rows:current,mounts:undefined}
    const snapshot = fs.mkdtempSync(path.join(g.privateDir, 'unit-'))
    testing = true
    try {
      for (const [name, body] of rows) save(file(snapshot, name), body)
      if (mounts?.length) work({ kind:'read', detail:'自测只读挂载已完成上游 · ' + mounts.length + ' 位' })
      if (script === undefined) {
        work({kind:'test',detail:'作者自测 · 公开接口'})
        const examples = await g.examples!(snapshot,signal)
        signal.throwIfAborted()
        g.tested?.(rows,examples.passed,true)
        if (!examples.passed) g.draft?.invalidate()
        reportExamples(examples,'公开接口')
        return {examples,mounts,publicTests:await g.draft?.wait?.()}
      }
      work({ kind: 'test', detail: '作者自测 · 只读无网沙箱' })
      const command = python
        ? ['python3', '-B', '-S', '-']
        : ['node', '--permission', '--allow-fs-read=/work', '--no-warnings', '--input-type=module', '-']
      // Always re-establish current evidence after a failed supplemental
      // check. The two independent sandboxes see the same frozen files.
      const [scriptRun,contractRun]=await Promise.allSettled([
        sandboxRun(snapshot, command, 30000, signal, script, 4096),
        g.examples?.(snapshot,signal),
      ])
      if (scriptRun.status==='rejected') throw scriptRun.reason
      if (contractRun.status==='rejected') throw contractRun.reason
      signal.throwIfAborted()
      const result=scriptRun.value, examples=contractRun.value
      const ok=result.code===0 && (!g.examples || examples?.passed===true)
      lastScript = script
      g.tested?.(rows,ok,!!examples)
      if (!ok) g.draft?.invalidate()
      if (examples) reportExamples(examples,'公开接口复核')
      work({
        kind: result.code ? 'error' : 'result',
        detail: '作者自测 · 退出码 ' + result.code + ' · ' + result.ms + ' ms',
      })
      return {
        code: result.code, examples,
        stdout: safeMessage(result.stdout),
        stderr: safeMessage(result.stderr),
        trimmed: result.trimmed,
        ...(result.code ? {rerun:'reuse:true'} : {}),
        mounts,
        publicTests: await g.draft?.wait?.(),
      }
    } catch (err) {
      g.tested?.([],false,false)
      g.draft?.invalidate()
      throw err
    } finally {
      testing = false
      if (path.dirname(snapshot) === g.privateDir && fs.realpathSync.native(snapshot) === snapshot)
        fs.rmSync(snapshot, { recursive: true, force: true })
    }
  }
  if (!opening) return tools
  // Even read-only tools and the mailbox wait for the same sealed copy.
  return tools.map<Capability>(tool=>({...tool,async invoke(args,signal) {
    signal.throwIfAborted()
    await opening.ready
    return tool.invoke(args,signal)
  }}))
}
