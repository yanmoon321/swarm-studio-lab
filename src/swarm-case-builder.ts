import fs from 'node:fs'
import path from 'node:path'
import { sandboxRun } from './swarm-sandbox.js'
import { safeMessage } from './swarm-work.js'

// json.dumps maps both tuples and lists to arrays. Preserve the type of
// positional arguments separately, without reserving keys inside user data.
// Reject other lossy shapes before locking in a false regression.
const pythonCases = `
import json as _json
def _serialize_cases(rows):
    def checked(value):
        if type(value) is dict:
            if any(type(k) is not str for k in value):
                raise TypeError("JSON object keys must be strings")
            for v in value.values():
                checked(v)
        elif type(value) is list:
            for v in value:
                checked(v)
        elif type(value) not in (str, int, float, bool, type(None)):
            raise TypeError("use JSON values, tuples only as positional arguments")
    result = []
    for row in rows:
        if type(row) is not dict or "tupleArgs" in row:
            raise TypeError("define cases as dicts, use actual Python tuples in args")
        args = row["args"]
        if type(args) is not list:
            raise TypeError("args must be a list of positional arguments")
        positions = [i for i,v in enumerate(args) if type(v) is tuple]
        if positions:
            row = dict(row, args=[list(v) if type(v) is tuple else v for v in args], tupleArgs=positions)
        checked(row)
        result.append(row)
    _json.dumps(result,ensure_ascii=False,allow_nan=False).encode("utf-8")
    print(_json.dumps(result,allow_nan=False,separators=(",",":")))
_serialize_cases(cases)
`

// Only an independent reviewer can build data, before receiving the merge.
// Never pass an implementation, dependency, caller environment, previous
// answer or assertion capability to the program. Its output is not proof.
export function caseBuilder(base:string,language:'node'|'python',accept:(value:unknown)=>string|undefined) {
  let busy=false, attempts=0
  let frozen:string|undefined
  return {
    async derive(program:string,signal:AbortSignal) {
      if (busy || frozen || ++attempts>3) throw Error('预备反例已冻结、正在计算或超过次数')
      const dir=fs.mkdtempSync(path.join(base,'derive-'))
      busy=true
      try {
        const python=language==='python'
        const cmd=python ? ['python3','-I','-B','-S','-'] :
          ['node','--permission','--no-warnings','--input-type=module','-']
        const emit=python
          ? pythonCases
          : '\n;console.log(JSON.stringify(cases,(_,v)=>typeof v==="bigint"?String(v):v))\n'
        const result=await sandboxRun(dir,cmd,12000,signal,program+'\n'+emit,65536)
        signal.throwIfAborted()
        if (result.code || result.trimmed) return JSON.stringify({
          ready:false,error:'独立计算失败或输出过长。只定义 cases，勿打印。',detail:safeMessage(result.stderr).slice(-440),
        })
        try {
          const rows=JSON.parse(result.stdout,(_key,value,context?:{source?:string})=>{
            if (typeof value!=='number') return value
            if (!Number.isFinite(value)) throw Error()
            if (!Number.isInteger(value) || Number.isSafeInteger(value)) return value
            if (python && context?.source && /^-?[1-9]\d*$/.test(context.source)) return {$int:context.source}
            throw Error()
          })
          const json=accept(rows)
          if (json && Array.isArray(rows) && Buffer.byteLength(json)<=32768) {
            frozen=json
            return JSON.stringify({ready:true,count:rows.length})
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
