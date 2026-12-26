import { isDeepStrictEqual as equal } from 'node:util'
import { z } from 'zod'

// Per-author public test data only. No paths into the filesystem, function
// names, evaluator, or code in the payload. Keep the schema usable over ACP.
const changes = z.record(z.string(), z.unknown())
export const variants = z.array(z.strictObject({
  base: z.number().int().min(1).max(16),
  args: changes,
  expect: changes.optional(),
})).min(1).max(16)

export type Example = {module:string;member:string;args:unknown[];expect:{'':unknown};pure?:boolean}

export class RegisteredChecksError extends Error {}

function invalid(): never {
  throw Error('边界补测须基于本人公开示例，按现有路径提供不同且类型匹配的输入和完整预期')
}

// Only the replace operation on existing JSON Pointer locations. Refuse
// overlapping pointers so JSON object member order cannot change a case.
function replace(value:unknown, edits:Record<string,unknown>):unknown {
  const keys = Object.keys(edits)
  if (keys.length > 64) return invalid()
  if (Object.hasOwn(edits,'')) return keys.length === 1 ? edits[''] : invalid()
  const copy = structuredClone(value)
  for (const pointer of keys) {
    if (!pointer.startsWith('/') || /~(?![01])/.test(pointer) ||
        keys.some(other => other.startsWith(pointer + '/'))) return invalid()
    let current:unknown = copy
    const parts = pointer.slice(1).split('/')
    for (const [i,part] of parts.entries()) {
      const key = part.replaceAll('~1','/').replaceAll('~0','~')
      if (key === '__proto__' || key === 'constructor' || key === 'prototype' ||
          current === null || typeof current !== 'object' || !Object.hasOwn(current,key) ||
          (Array.isArray(current) && !/^(?:0|[1-9]\d*)$/.test(key))) return invalid()
      const record = current as Record<string,unknown>
      if (i === parts.length-1) record[key] = edits[pointer]
      else current = record[key]
    }
  }
  return copy
}

function sameCall(a:Example,b:Example) {
  return a.module === b.module && a.member === b.member && equal(a.args,b.args)
}

export function authorVariants(
  examples:readonly Example[],
  accepts:(base:Example,args:unknown,result:unknown)=>boolean,
  decode:(text:string)=>unknown,
) {
  let current:Example[] = []
  return {
    active:()=>current.length>0,
    batch:()=>current,
    // Validate before the edit. Install only after its entire write succeeds.
    prepare(input:unknown) {
      const text = JSON.stringify(input)
      if (!text || Buffer.byteLength(text)>32768) return invalid()
      const decoded = decode(text)
      if (!equal(input,decoded)) return invalid()
      const next:Example[] = []
      for (const {base,args,expect} of variants.parse(decoded)) {
        const original = examples[base-1]
        if (!original) return invalid()
        const values = replace(original.args,args)
        const result = replace(original.expect[''],expect ?? {})
        if (!Array.isArray(values) || !accepts(original,values,result)) return invalid()
        const row = {...original,args:values,expect:{'':result}}
        if ([...examples,...next].some(known=>sameCall(row,known))) return invalid()
        next.push(row)
      }
      if (Buffer.byteLength(JSON.stringify(next)) > 32768) return invalid()
      // Keep even failed inputs in order across edits and script retries.
      // Explicit expectation corrections and additional cases are allowed.
      if (current.some((old,i)=>!next[i] || !sameCall(old,next[i])))
        throw new RegisteredChecksError('不能省略或替换已登记的补测输入。沿用原用例请不传 checks，更正预期或追加时须按原顺序提交全部用例，保持原实参。')
      return () => { current = next }
    },
  }
}
