import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Example } from './swarm-variants.js'
import { sandboxRun } from './swarm-sandbox.js'
import { safeMessage } from './swarm-work.js'

// JSON round trips lose tuples and integral floats. Preserve the type of
// arguments separately, without reserving keys inside user data.
// Reject other lossy shapes before locking in a false regression.
const pythonCases = `
import json as _json
def _serialize_cases(rows):
    def checked(value, path=None):
        if type(value) is dict:
            if any(type(k) is not str for k in value):
                raise TypeError("JSON object keys must be strings")
            for k,v in value.items():
                checked(v,None if path is None else path+"/"+k.replace("~","~0").replace("/","~1"))
        elif type(value) is list:
            for i,v in enumerate(value):
                checked(v,None if path is None else path+"/"+str(i))
        elif path is not None and type(value) in (int,float):
            if abs(value)>9007199254740991 or str(value)=="-0.0":
                raise ValueError("argument outside lossless numeric range")
            if type(value) is float and value.is_integer():
                floats.append(path)
        elif type(value) not in (str, int, float, bool, type(None)):
            raise TypeError("use JSON values, tuples only as positional arguments")
    result = []
    for row in rows:
        if type(row) is not dict or "tupleArgs" in row or "floatArgs" in row:
            raise TypeError("define cases as dicts, use actual Python tuples in args")
        args = row["args"]
        if type(args) is not list:
            raise TypeError("args must be a list of positional arguments")
        positions = [i for i,v in enumerate(args) if type(v) is tuple]
        if positions:
            row = dict(row, args=[list(v) if type(v) is tuple else v for v in args], tupleArgs=positions)
        floats = []
        checked(row["args"],"")
        checked({k:v for k,v in row.items() if k!="args"})
        if floats:
            row = dict(row, floatArgs=sorted(floats,key=lambda s:s.encode("utf-16-be")))
        result.append(row)
    _json.dumps(result,ensure_ascii=False,allow_nan=False).encode("utf-8")
    print(_json.dumps(result,allow_nan=False,separators=(",",":")))
`

// Only public arguments enter the empty sandbox. The expected values stay
// with the host. Keep the original arguments even for a mutating reference.
function referenceProgram(python:boolean, anchors:readonly Example[]) {
  const {module,member}=anchors[0]
  const data=JSON.stringify(JSON.stringify([module,member,anchors.map(e=>e.args)]))
  return python ? `
import copy as _copy
_module,_member,_public=_json.loads(${data})
def _reference(a):
    return dict(module=_module,member=_member,args=a,pure=True,expect={"":oracle(*_copy.deepcopy(a))})
if type(inputs) is not list or not inputs:
    raise ValueError("inputs must be a nonempty list of argument lists")
_serialize_cases([_reference(a) for a in _public+inputs]+globals().get("cases",[]))
` : `
;{
  const [module,member,baseline]=JSON.parse(${data})
  if (!Array.isArray(inputs) || !inputs.length) throw Error("inputs must be a nonempty array of argument arrays")
  const rows=[...baseline,...inputs].map(args=>({
    module,member,args,pure:true,expect:{"":oracle(...structuredClone(args))}
  }))
  if (typeof cases!=="undefined") rows.push(...cases)
  console.log(JSON.stringify(rows,(_,v)=>{
    if (typeof v==="number" && !Number.isFinite(v) || typeof v==="undefined" || v instanceof Promise)
      throw Error("oracle must return a synchronous JSON value")
    return typeof v==="bigint"?String(v):v
  }))
}
`
}

// Only an independent reviewer can build data, before receiving the merge.
// Never pass an implementation, dependency, caller environment, previous
// answer or assertion capability to the program. Its output is not proof.
export function caseBuilder(base:string,language:'node'|'python',
  accept:(value:unknown)=>string|{error:string}|undefined, anchors?:readonly Example[]) {
  let busy=false, attempts=0
  let frozen:string|undefined
  return {
    async derive(program:string,signal:AbortSignal,reference=false) {
      if (busy || frozen || ++attempts>3) throw Error('预备反例已冻结、正在计算或超过次数')
      if (reference && !anchors?.length) throw Error('参考计算仅用于单一已声明纯函数')
      const dir=fs.mkdtempSync(path.join(base,'derive-'))
      busy=true
      try {
        const python=language==='python'
        const cmd=python ? ['python3','-I','-B','-S','-'] :
          ['node','--permission','--no-warnings','--input-type=module','-']
        const emit=reference ? (python ? pythonCases : '')+referenceProgram(python,anchors!) : python
          ? pythonCases+'\n_serialize_cases(cases)\n'
          : '\n;console.log(JSON.stringify(cases,(_,v)=>typeof v==="bigint"?String(v):v))\n'
        const result=await sandboxRun(dir,cmd,12000,signal,program+'\n'+emit,65536)
        signal.throwIfAborted()
        if (result.code || result.trimmed) return JSON.stringify({
          ready:false,error:reference?'参考计算失败或输出过长。定义 oracle 和 inputs，勿打印。':
            '独立计算失败或输出过长。只定义 cases，勿打印。',detail:safeMessage(result.stderr).slice(-440),
        })
        try {
          const output=JSON.parse(result.stdout,(_key,value,context?:{source?:string})=>{
            if (typeof value!=='number') return value
            if (!Number.isFinite(value)) throw Error()
            if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value
            if (python && context?.source && /^-?[1-9]\d*$/.test(context.source)) return {$int:context.source}
            throw Error()
          })
          if (!Array.isArray(output)) throw Error()
          const calibrated=reference ? anchors!.length : 0
          for (let i=0;i<calibrated;i++) {
            if (!isDeepStrictEqual(output[i],anchors![i])) return JSON.stringify({
              ready:false,conflict:i+1,error:'参考计算与第 '+(i+1)+' 个公开示例矛盾，按需求修正算法后重试。尚未执行候选。',
            })
          }
          const rows=output.slice(calibrated)
          const json=accept(rows)
          if (typeof json==='object') return JSON.stringify({ready:false,...json})
          if (json && Array.isArray(rows) && Buffer.byteLength(json)<=32768) {
            frozen=json
            return JSON.stringify({ready:true,count:rows.length,...(calibrated ? {calibrated} : {})})
          }
        } catch { /* No project code or probe has run. Allow repairing the builder. */ }
        return JSON.stringify({ready:false,error:'cases 必须符合反例结构，1 至 16 项且不超过 32 KiB，不能输出多余文字'})
      } finally {
        busy=false
        if (path.dirname(dir)===base && fs.realpathSync.native(dir)===dir)
          fs.rmSync(dir,{recursive:true,force:true})
      }
    },
    sealed() {
      if (!frozen || busy) throw Error('须先完成独立反例计算')
      return frozen
    },
  }
}
