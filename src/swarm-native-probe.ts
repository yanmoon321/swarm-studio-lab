import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { templates } from './workspace.js'
import { sandboxRun } from './swarm-sandbox.js'
import type { NodeDependencies } from './swarm-deps.js'
import type { IntegerTarget, ProbeDiagnostic } from './swarm-probe.js'
import { safeMessage, safeRelativePath } from './swarm-work.js'

type Spec = {module: string; member?: string; args: unknown[]; expect: Record<string,unknown>; keys?: string[]; pure?: boolean}
type Row = { keys: unknown; result: [string,string][] }

export function jsModule(name: string) {
  return /\.[cm]?[jt]s$/.test(name) && !/\.d\.[cm]?ts$/.test(name) && safeRelativePath(name)
}

function valid(item: Spec, modules: Set<string>, exact: boolean) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || !Array.isArray(item.args) ||
      (item.pure !== undefined && typeof item.pure !== 'boolean') ||
      (item.keys !== undefined && (!Array.isArray(item.keys) || item.keys.some(k => typeof k !== 'string') ||
        new Set(item.keys).size !== item.keys.length))) return 'format'
  if (!modules.has(item.module) || (item.member !== undefined && typeof item.member !== 'string')) return 'module'
  if (!item.expect || typeof item.expect !== 'object' || Array.isArray(item.expect) ||
      Object.keys(item.expect).length < 1 || Object.keys(item.expect).length > 32) return 'expectation'
  if (exact) {
    const todo = Object.values(item.expect)
    while (todo.length) {
      const next = todo.pop()
      if (typeof next === 'number' && Number.isInteger(next) && !Number.isSafeInteger(next)) return 'expectation'
      if (next && typeof next === 'object') for (const child of Object.values(next)) todo.push(child)
    }
  }
  return undefined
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
  dependencies?: NodeDependencies) {
  const modules = new Set(allowed.filter(jsModule))
  const guest = fs.readFileSync(path.join(templates,'swarm-guest.cjs'),'utf8')
  const missing = new Map<string,string>()
  targets.forEach(({module, member, paths}, i) => {
    const name = module + (member ? '#' + member : '')
    missing.set(String(i), name + ' 的不可表示整数')
    paths.forEach((key,j) => missing.set(i + ':' + j, name + ' ' + (key || '整个返回值')))
  })
  const prior = archive.flat() as Spec[]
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
        const error = valid(spec, modules, !!targets.length)
        if (error) return fail(error, i)
      }
    } catch { return fail('format') }
    const fresh = retry || cases.some(s => !prior.some(old => old.module === s.module &&
      old.member === s.member && equal(old.args, s.args)))
    const id = randomUUID()
    const calls = cases.map(({module:name,member,args,expect,pure,keys}) =>
      ({ name, member, args, fields:Object.keys(expect), pure, shape:!!keys }))
    const res = await sandboxRun(root, ['node','--permission','--allow-fs-read=/work','--no-warnings',
      ...(dependencies ? ['--allow-fs-read=/node_modules'] : []),
      '--frozen-intrinsics','--max-old-space-size=512','-e', guest], timeout, signal,
      JSON.stringify({id,calls}), 262144, dependencies)
    signal.throwIfAborted()
    if (res.code || res.trimmed) return fail('command',undefined,'退出码 ' + res.code)
    const covered = new Set<string>()
    try {
      const frame = JSON.parse(res.stdout) as { id:string; kind:string; rows:Row[] }
      if (frame.id !== id || !Array.isArray(frame.rows) || frame.rows.length > cases.length) return fail('receipt')
      for (const [i,row] of frame.rows.entries()) {
        const spec = cases[i], fields = Object.keys(spec.expect)
        if (!Array.isArray(row.result) || row.result.length !== fields.length) return fail('receipt')
        if (spec.keys && !equal([...spec.keys].sort(),row.keys)) return fail('mismatch',i,'返回键集合不符')
        for (const [j,key] of fields.entries()) {
          const expected = spec.expect[key]
          const slots = targets.flatMap((t,a) => {
            const b = t.paths.indexOf(key)
            return t.module === spec.module && t.member === spec.member && b >= 0 ? [{a,b}] : []
          })
          const actual = readValue(row.result[j], !!slots.length)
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
    if (!fresh) return fail('format',undefined,'需要至少一个新的实参组合')
    for (const slot of covered) missing.delete(slot)
    if (retry) return {passed:true, count:cases.length}
    const start = count + 1
    count += cases.length
    report(true)
    return {passed:true, count:cases.length, first:start, last:count, outstanding:[...missing.values()]}
  }
  return {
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
    close() { closed = true; stop.abort() },
  }
}
