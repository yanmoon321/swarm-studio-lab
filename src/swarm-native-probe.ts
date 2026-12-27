import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { templates } from './workspace.js'
import { pythonArguments, pythonSupervisor } from './swarm-python.js'
import { sandboxRun } from './swarm-sandbox.js'
import type { NodeDependencies } from './swarm-deps.js'
import type { IntegerTarget, ProbeDiagnostic } from './swarm-probe.js'
import { safeMessage, safeRelativePath } from './swarm-work.js'

type Spec = {module: string; member?: string; args: unknown[]; tupleArgs?:number[]; floatArgs?:string[]; expect: Record<string,unknown>; keys?: string[]; pure?: boolean; raises?: boolean|'throw'|'reject'}
type Row = { keys: unknown; result: [string,string][] }

export function jsModule(name: string) {
  return /\.[cm]?[jt]s$/.test(name) && !/\.d\.[cm]?ts$/.test(name) && safeRelativePath(name)
}

export function probeModule(name: string, language?: string) {
  return language === 'python'
    ? /^(?:[a-zA-Z_]\w*\/)*[a-zA-Z_]\w*\.py$/.test(name) && safeRelativePath(name)
    : (language === undefined || language === 'node') && jsModule(name)
}

function valid(item: Spec, modules: Set<string>, exact: boolean, python: boolean) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || !Array.isArray(item.args) ||
      (item.pure !== undefined && typeof item.pure !== 'boolean') ||
      (item.keys !== undefined && (!Array.isArray(item.keys) || item.keys.some(k => typeof k !== 'string') ||
        new Set(item.keys).size !== item.keys.length))) return 'format'
  if (!modules.has(item.module) || (item.member !== undefined && typeof item.member !== 'string')) return 'module'
  if (!item.expect || typeof item.expect !== 'object' || Array.isArray(item.expect) ||
      Object.keys(item.expect).length < 1 || Object.keys(item.expect).length > 32) return 'expectation'
  if (item.raises !== undefined && (python ? typeof item.raises !== 'boolean'
    : item.raises !== 'throw' && item.raises !== 'reject')) return 'format'
  if (item.raises && (item.keys || Object.keys(item.expect).length !== 1 || typeof item.expect[''] !== 'string' ||
      !(python ? /^[A-Z]\w*Error$/ : /^(?:Aggregate|Eval|Range|Reference|Syntax|Type|URI)?Error$/).test(item.expect[''])))
    return 'expectation'
  if (item.floatArgs!==undefined) {
    if (!python) return 'format'
    try { pythonArguments(item.args,item.floatArgs) } catch { return 'format' }
  }
  if (item.tupleArgs!==undefined && (!python || !Array.isArray(item.tupleArgs) || !item.tupleArgs.length ||
    item.tupleArgs.some((n,i,a)=>!Number.isSafeInteger(n) || n<0 || (i>0 && a[i-1]>=n) ||
      !Array.isArray(item.args[n])))) return 'format'
  if (python && (!item.member || !/^[a-zA-Z]\w*$/.test(item.member))) return 'module'
  if (exact || python) {
    const todo = [...Object.values(item.expect), ...(python ? item.args : [])]
    while (todo.length) {
      const next = todo.pop()
      if (typeof next === 'number' && Number.isInteger(next) && !Number.isSafeInteger(next)) return 'expectation'
      if (next && typeof next === 'object') for (const child of Object.values(next)) todo.push(child)
    }
  }
  return undefined
}

function pythonValue(pair: unknown) {
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[1] !== 'string') throw Error()
  // Only a real integer token can produce a marker. The reviver runs on the
  // original tree, not the objects it creates. Reject marker-shaped objects
  // at every depth, and never convert the rounded JS value back to digits.
  if (pair[0] === 'integer' && /^-?[1-9]\d*$/.test(pair[1]) && !Number.isSafeInteger(Number(pair[1])))
    return {$int:pair[1]}
  if (pair[0] !== 'python') throw Error()
  return JSON.parse(pair[1], (_key,value,context?:{source?:string}) => {
    if (value && typeof value === 'object' && Object.hasOwn(value,'$int')) throw Error()
    if (typeof value !== 'number') return value
    if (Number.isFinite(value) && !Number.isInteger(value)) return value
    const raw = context?.source
    if (!raw || !/^(?:0|-?[1-9]\d*)$/.test(raw)) throw Error()
    return Number.isSafeInteger(value) ? value : {$int:raw}
  })
}

function readValue(pair: unknown, exact: boolean) {
  if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[1] !== 'string') throw Error()
  if (pair[0] === 'bigint' && /^(?:0|-?[1-9]\d*)$/.test(pair[1])) return pair[1]
  if (pair[0] !== 'json') throw Error()
  const value = JSON.parse(pair[1])
  if (JSON.stringify(value) !== pair[1]) throw Error()
  if (exact && Number.isInteger(value) && !Number.isSafeInteger(value)) return BigInt(value).toString()
  return value
}

// Only this process can compare observations, admit a batch, or persist
// the exact original failure prefix. Guest stdout is always untrusted.
export function nativeProbe(root: string, allowed: string[], targets: IntegerTarget[], archive: unknown[],
  report: (pass: boolean, error?: ProbeDiagnostic) => void, deadlineMs: number, parent: AbortSignal,
  dependencies?: NodeDependencies, language = 'node',
  options:{publicInputs?:readonly Pick<Spec,'module'|'member'|'args'|'tupleArgs'|'floatArgs'>[]; jsonOnly?:boolean;
    entries?:readonly {module:string;member:string;tuple:boolean}[]} = {}) {
  if (language !== 'node' && language !== 'python') throw Error('不支持的独立断言语言')
  const python = language === 'python'
  if (python && targets.length) throw Error('Python 模块不能替代 JavaScript 精确整数验收')
  const modules = new Set(allowed.filter(name => probeModule(name,language)))
  const extra = options.entries ?? []
  if (extra.some(e => modules.has(e.module) || !probeModule(e.module,language) || (!python && e.tuple)))
    throw Error('只读入口不符合本轮权限')
  const allowedFiles = new Set([...modules,...extra.map(e => e.module)])
  const endpoint = (name:string,member?:string) => extra.find(e => e.module === name && e.member === member)
  const guest = fs.readFileSync(path.join(templates,python ? 'swarm-guest.py' : 'swarm-guest.cjs'),'utf8')
  const missing = new Map<string,string>()
  targets.forEach(({module, member, paths}, i) => {
    const name = module + (member ? '#' + member : '')
    missing.set(String(i), name + ' 的不可表示整数')
    paths.forEach((key,j) => missing.set(i + ':' + j, name + ' ' + (key || '整个返回值')))
  })
  // Private to this verifier. A successful batch can be inspected without
  // executing it twice, affecting freshness, or trusting a remembered input.
  const receipts: string[] = []
  // Only the host can attest to a new, independently checked invocation.
  // Never export private arguments, expected values or field names to the board.
  const evidence: ({module:string; method:string} | undefined)[] = []
  // Public examples may be run again, never the sole "fresh" evidence.
  const prior = [...archive.flat() as Spec[], ...(options.publicInputs ?? [])]
  const freshInput = (s:Spec) => !prior.some(old => old.module === s.module &&
    old.member === s.member && equal(old.args, s.args) && equal(old.tupleArgs,s.tupleArgs) &&
    equal(old.floatArgs,s.floatArgs))
  function invalidCase(spec:Spec) {
    if (options.jsonOnly && spec?.raises) return 'expectation'
    return valid(spec, allowedFiles, !!targets.length, python) ??
      (!modules.has(spec.module) && !endpoint(spec.module,spec.member) ? 'module' : undefined)
  }
  let count = 0
  const stop = new AbortController()
  let active = false, closed = false, replayed = !archive.length, attempts = 0
  async function run(group: unknown, retry: boolean, signal: AbortSignal, timeout: number) {
    const cases: Spec[] = Array.isArray(group) ? group : [group]
    function fail(kind: string, i?: number, detail = '') {
      const capture = i !== undefined && ['runtime','missing','mismatch'].includes(kind)
      report(false, { kind, index: i === undefined ? undefined : i+1,
        sample: retry ? group : capture ? (i === 0 ? cases[0] : cases.slice(0, i!+1)) : undefined })
      return { passed:false, error: kind, index: i === undefined ? undefined : i+1, detail }
    }
    try {
      const body = JSON.stringify(group)
      if (!cases.length || cases.length > 16 || Buffer.byteLength(body) > 32768 ||
          !equal(group, JSON.parse(body))) return fail('format')
      for (const [i, spec] of cases.entries()) {
        const error = invalidCase(spec)
        if (error) return fail(error, i)
      }
    } catch { return fail('format') }
    const fresh = cases.map(freshInput)
    const id = randomUUID()
    const calls = cases.map(({module:name,member,args,tupleArgs,floatArgs,expect,pure,keys,raises}) =>
      ({ name, member, args, tupleArgs, floatArgs, fields:Object.keys(expect), pure, shape:!!keys,
        raises:!!raises, tuple:endpoint(name,member)?.tuple }))
    const command = python ? ['python3','-I','-B','-S','-c',guest] : ['node','--permission','--allow-fs-read=/work','--no-warnings',
      ...(dependencies ? ['--allow-fs-read=/node_modules'] : []),
      '--frozen-intrinsics','--max-old-space-size=512','-e', guest]
    const res = await sandboxRun(root, command, timeout, signal,
      python ? pythonSupervisor(id,calls) : JSON.stringify({id,calls}), 262144, dependencies)
    signal.throwIfAborted()
    if (res.code || res.trimmed) return fail('command',undefined,'退出码 ' + res.code)
    const covered = new Set<string>()
    try {
      const frame = JSON.parse(res.stdout) as { id:string; kind:string; rows:Row[] }
      if (frame.id !== id || !Array.isArray(frame.rows) || frame.rows.length > cases.length) return fail('receipt')
      for (const [i,row] of frame.rows.entries()) {
        const spec = cases[i], fields = Object.keys(spec.expect)
        if (!Array.isArray(row.result) || row.result.length !== fields.length) return fail('receipt')
        // Neither a returned string nor a throw in place of a rejection
        // can certify an exception. These cases cover no integer fields.
        if (!python && spec.raises) {
          if (row.keys !== null || !equal(row.result,[[spec.raises,spec.expect['']]]))
            return fail('mismatch',i,'抛出方式或内置异常类型不符')
          continue
        }
        if (spec.keys && (!Array.isArray(row.keys) || !equal([...spec.keys].sort(),[...row.keys].sort()))) return fail('mismatch',i,'返回键集合不符')
        for (const [j,key] of fields.entries()) {
          const expected = spec.expect[key]
          const slots = targets.flatMap((t,a) => {
            const b = t.paths.indexOf(key)
            return t.module === spec.module && t.member === spec.member && b >= 0 ? [{a,b}] : []
          })
          if (options.jsonOnly && row.result[j]?.[0] !== (python ? 'python' : 'json')) return fail('mismatch',i)
          let actual
          try { actual = python ? pythonValue(row.result[j]) : readValue(row.result[j], !!slots.length) }
          catch { return fail(python ? 'mismatch' : 'receipt',i) }
          if (!equal(actual, expected)) return fail('mismatch',i,safeMessage(JSON.stringify({
            key, expected, actual }).slice(0,1000)))
          if (slots.length) {
            if (!Number.isSafeInteger(expected) && !(typeof expected === 'string' && /^(?:0|-?[1-9]\d*)$/.test(expected)))
              return fail('mismatch',i,'须逐叶断言精确整数')
            const n = Number(expected)
            for (const {a,b} of slots) {
              covered.add(a + ':' + b)
              if (!Number.isFinite(n) || BigInt(n) !== BigInt(expected as string | number)) covered.add(String(a))
            }
          }
        }
      }
      if (frame.rows.length < cases.length)
        return ['runtime','module','missing','mismatch'].includes(frame.kind)
          ? fail(frame.kind,frame.rows.length) : fail('receipt')
      if (frame.kind !== 'complete') return fail('receipt')
    } catch { return fail('receipt') }
    if (!retry && !fresh.some(Boolean)) return fail('format',undefined,'需要至少一个新的实参组合')
    for (const slot of covered) missing.delete(slot)
    if (retry) return {passed:true, count:cases.length}
    const start = count + 1
    count += cases.length
    report(true)
    for (const [i,call] of calls.entries()) {
      receipts.push(JSON.stringify({index:start+i, module:call.name, member:call.member, args:call.args, tupleArgs:call.tupleArgs, floatArgs:call.floatArgs,
        fields:call.fields, pure:!!call.pure, raises:cases[i].raises ?? false, matched:true}))
      evidence.push(fresh[i] ? {
        module:call.name,
        method:'独立断言 #' + (start+i) + ' · ' + call.args.length + ' 个实参 · ' +
          (call.tupleArgs ? call.tupleArgs.length+' 个元组实参 · ' : '') +
          (call.floatArgs ? call.floatArgs.length+' 处浮点类型 · ' : '') +
          (call.raises ? (python ? '异常类型匹配' : cases[i].raises === 'throw'
            ? '同步抛出类型匹配' : 'Promise 拒绝类型匹配') : call.fields.length + ' 项返回值匹配') +
          (call.pure ? ' · 核对输入不变' : ''),
      } : undefined)
    }
    const tupleArguments=calls.reduce((n,c)=>n+(c.tupleArgs?.length ?? 0),0)
    const floatArguments=calls.reduce((n,c)=>n+(c.floatArgs?.length ?? 0),0)
    return {passed:true, count:cases.length, first:start, last:count, arities:calls.map(c=>c.args.length),
      ...(tupleArguments ? {tupleArguments} : {}),
      ...(floatArguments ? {floatArguments} : {}),
      outstanding:[...missing.values()]}
  }
  return {
    // A readable reference is not an executable grant. Export only the
    // module names already accepted here, never the private test contents.
    modules: [...allowedFiles],
    // A private pre-execution check only. No guest, receipts, coverage or
    // journal writes. The actual run still validates the entire batch.
    validatePrepared(cases:readonly unknown[]) {
      for (const [i,spec] of cases.entries()) {
        const problem=invalidCase(spec as Spec)
        if (problem==='module') return '独立反例 '+(i+1)+' 超出已授权模块或导出，未执行。可读源码不代表可调用。'
        if (problem) return '独立反例 '+(i+1)+' 的断言格式不符 · '+problem
      }
      if (!(cases as Spec[]).some(freshInput)) return '须增加新实参，历史失败序列和公开示例不能替代独立新样本'
      return undefined
    },
    async replay() {
      if (closed || active || replayed) throw Error('无待重放序列或通道已关闭')
      const limit = Date.now() + deadlineMs
      active = true
      try {
        const signal = AbortSignal.any([parent,stop.signal])
        for (const group of archive) {
          const row = await run(group,true,signal,limit-Date.now())
          if (!row.passed) return JSON.stringify(row)
        }
        replayed = true
        return '已自动 --replay 重放 ' + archive.length + ' 组历史失败序列，全部通过。另需新反例。'
      } finally { active = false }
    },
    async submit(json: string, cancel: AbortSignal) {
      if (closed || active || !replayed || ++attempts > 16) throw Error('通道繁忙、重放未通过或本轮已结束')
      active = true
      const signal = AbortSignal.any([parent,stop.signal,cancel])
      try {
        signal.throwIfAborted()
        let value
        try { value = JSON.parse(json) }
        catch { report(false,{kind:'format'}); return '{"passed":false,"error":"format"}' }
        return JSON.stringify(await run(value,false,signal,deadlineMs))
      } catch {
        if (!closed) report(false,{kind:'command'})
        throw Error('沙箱检查未完成')
      } finally { active = false }
    },
    assertIdle() {
      if (active || closed) throw Error('独立验收仍有未完成请求')
    },
    replayed: () => replayed,
    missingExact: () => !!missing.size,
    outstanding: () => [...missing.values()],
    exactObserved: () => !!targets.length && !missing.size,
    measured: (module:string) => !closed && !parent.aborted && !active && evidence.some(row=>row?.module===module),
    inspect(index: number) {
      if (closed || parent.aborted || active || !Number.isSafeInteger(index) || index < 1 || index > receipts.length)
        throw Error('本轮无可读的该序号通过凭据')
      return receipts[index-1]
    },
    evidence(index:number) {
      if (!closed && !active && !parent.aborted && Number.isSafeInteger(index) && index > 0)
        return evidence[index-1]
      return undefined
    },
    close() { closed = true; receipts.length = evidence.length = 0; stop.abort() },
  }
}
