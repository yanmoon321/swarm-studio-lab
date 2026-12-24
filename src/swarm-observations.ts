import { createHash } from 'node:crypto'
import { z } from 'zod'

// Short-lived host-managed exchanges. Never rewrite Codex or another
// executor's private transcript, the Rust journal, or the review evidence.
const action = z.strictObject({tool:z.string().min(1).max(64),input:z.record(z.string(),z.unknown())})
export type Action = z.infer<typeof action>
export type Exchange = { action:Action; observation:string }

function eligible(call:Action, result:string, protectedPaths: ReadonlySet<string>) {
  try {
    if (Buffer.byteLength(result) < 1024) return false
    if (call.tool === 'read_source') {
      const files = call.input.files
      if (!Array.isArray(files) || !files.length || files.some(p => typeof p !== 'string' || protectedPaths.has(p)))
        return false
      const list: unknown = JSON.parse(result)
      return Array.isArray(list) && list.length === files.length && list.every((row,i) =>
        Array.isArray(row) && row.length === 2 && row[0] === files[i] && typeof row[1] === 'string')
    }
    if (call.tool !== 'run_selftest') return false
    const row = JSON.parse(result)
    return row?.code === 0 && row.trimmed === false && row.stderr === '' && typeof row.stdout === 'string' &&
      Object.keys(row).every(k => ['code','stdout','stderr','trimmed'].includes(k))
  } catch { return false }
}

// Keep two subsequent requests in full. Never trim public contracts,
// human/board messages, open diagnostics, candidate review or replay.
// A recall returns the exact original observation, not a new check.
export function observations(options:{author:boolean;protect?:readonly string[];repair?:boolean}) {
  const keep = new Set(options.protect)
  const history: (Exchange & {short?:string})[] = []
  const hidden = new Set<number>()
  const masks = options.author && !options.repair
  let bytes = 0, saved = 0, restored = 0
  return {
    get recall() { return masks },
    append(request:Action, result:string) {
      const parsed = action.parse(request)
      const id = history.length + 1
      const size = Buffer.byteLength(result)
      const cost = size + Buffer.byteLength(JSON.stringify(request))
      if (history.length >= 128 || size > 384*1024 || cost + bytes > 8*1024*1024)
        throw Error('受限执行超出本轮交互预算')
      bytes += cost
      const short = masks && eligible(parsed,result,keep) ? JSON.stringify({
        observation:id, bytes:size, tool:parsed.tool, status:'ok', recall:'read_observation',
        sha256:createHash('sha256').update(result).digest('hex'),
      }) : undefined
      history.push({action:structuredClone(parsed),observation:result,short})
    },
    view(): Exchange[] {
      return history.map(({action,observation,short},i) => {
        if (short !== undefined && i < history.length - 2) {
          hidden.add(i+1)
          saved += Buffer.byteLength(observation)-Buffer.byteLength(short)
          observation = short
        }
        return {action:structuredClone(action),observation}
      })
    },
    read(index:number) {
      if (!Number.isSafeInteger(index) || !hidden.has(index)) throw Error('本轮没有对应的折叠观测')
      restored++
      return history[index-1].observation
    },
    counts() { return {observations:history.length,masked:hidden.size,restored,elidedResponseBytes:saved} },
    clear() { history.length=0; hidden.clear(); bytes=0; saved=0; restored=0 },
  }
}
