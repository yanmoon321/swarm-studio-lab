import fs from 'node:fs'
import { constraints } from './swarm-contract.js'
import { mentionedPaths } from './swarm-checkout.js'
import { disjoint, ownership } from './ownership.js'
import { file, type Repo } from './workspace.js'
import { safeRelativePath } from './swarm-work.js'
import type { Member } from './swarm-build.js'
import type { Config } from './schema.js'

type Writers = NonNullable<Config['roles'][string]['swarmWriters']>

// Latency policy for independent work. This is the measured workload
// region, not a claim of price parity for any particular line count.
const parallelLines = 800
const linesPerWriter = 200

// Only the invoking host can provide the write boundary. A path appearing
// in Markdown, the inventory, a model response or a post never expands it.
export function teamPolicy(r: Repo, requested: string | undefined, configured: Writers | undefined,
  permitted: string[] = [], peers = false) {
  const raw = requested ?? configured ?? 'open'
  if (!/^(?:open|auto|[1-6])$/.test(String(raw))) throw Error('--writers 需要 auto、open 或 1 到 6')
  const mode: Writers = raw === 'auto' || raw === 'open' ? raw : Number(raw)
  if (peers && mode === 1) throw Error('任务要求同伴协作，不能限定一名作者，请使用 --writers open')
  const fixed = typeof mode === 'number' ? mode : undefined
  const scope: string[] = []
  for (const path of permitted) {
    if (!safeRelativePath(path) || path.trim() !== path || /[\x60]/.test(path) ||
        ownership(r,[path])[0] !== path || /^(?:\.agent-workflow|\.codex|\.agents|\.claude)(?:\/|$)/i.test(path))
      throw Error('--scope 仅接受明确的项目文件')
    const st = fs.lstatSync(file(r.root,path),{throwIfNoEntry:false})
    if (st && (!st.isFile() || st.nlink !== 1)) throw Error('--scope 需要独立普通文件')
    disjoint([path],scope)
    scope.push(path)
  }
  if (fixed && scope.length && fixed > scope.length) throw Error('作者人数超过授权路径数')
  const prompt = [
    fixed ? '主会话指定恰好 ' + fixed + ' 名开发作者。严格遵守人数，每人至少一个不重叠的文件。' :
      mode === 'auto' && !peers ? '主会话允许 1 至 6 名开发作者。先估计实现规模和耦合度。短任务或紧耦合任务集中给一人，预计至少 ' + parallelLines + ' 行、最大模块不超过一半且能独立验证时，可为缩短交付时间并行安排最多四人。费用优先时集中给一人。用户指定人数或协作要求优先。' : '',
    peers && mode !== 'open' ? '任务含明确同伴协作要求，至少分给两人。' : '',
    scope.length ? '调用方已限定全部可写文件。逐一分配，不得增减。授权清单 ' + JSON.stringify(scope) : '',
  ].filter(Boolean).join('\n')
  function check(team: Member[]) {
    if (!Array.isArray(team) || (fixed && team.length !== fixed) ||
        (peers && mode !== 'open' && team.length < 2)) throw Error('作者人数不符合调用方的分工要求')
    if (scope.length) {
      const files = team.flatMap(w => w.files ?? [])
      if (files.length !== scope.length || !scope.every(p => files.includes(p)))
        throw Error('分工必须逐项覆盖 --scope，不得增减文件')
    }
  }
  return {mode, fixed, scope, prompt, check, direct: !peers && (mode === 1 || mode === 'auto') && !!scope.length}
}

// A sufficient condition, not a general Markdown parser. Project instructions
// are still delivered in full through sharedContext. The public board only
// gets line ranges, never a copy of the private document. Unsupported layouts,
// excessive size or ambiguity delegate the entire plan to the coordinator.
export function directPlan(scope: string[], document: string, inventory: string, windowed=false,
  options: { fixedSolo?: boolean; boardGoal?: boolean; singleChain?:()=>boolean } = {}) {
  if (!scope.length || scope.length > 6 || Buffer.byteLength(document) > 4096) return
  const view = new Map<string,string>(JSON.parse(inventory))
  const paths = mentionedPaths(document)
  if (!scope.every(p => view.has(p) && paths.has(p))) return
  const sourceLines = scope.reduce((n,p) => n + view.get(p)!.split('\n').length, 0)
  if (windowed ? scope.length > 5 : sourceLines > 240) return
  const clauses: string[] = []
  const lines = document.split(/\r?\n/)
  let heading: number | undefined
  for (const [i,raw] of lines.entries()) {
    const line = raw.trim()
    if (!line) continue
    if (/^#{1,6}\s/.test(line)) { heading ??= i+1; continue }
    if (/^(?:\s{4}|\t|[ ]*(?:>|<|~~~|\x60\x60\x60|\||---))/.test(raw) ||
        [...line].length > 300 || clauses.length >= 6) return
    const ref = (heading === undefined ? '' : heading + '–') + (i+1)
    clauses.push((options.boardGoal ? '按首条用户目标原文第 ' : '按共享需求原文第 ') +
      ref + ' 行的全部条件逐项验证，给出可复现的输入或检查依据')
    heading = undefined
  }
  if (heading !== undefined || !clauses.length) return
  // Do not estimate work from fragment lengths. Only the host can supply
  // the optional full-source check for an eligible automatic assignment.
  if (windowed && scope.length>1 && !options.fixedSolo && !options.singleChain?.()) return
  return {
    constraints:constraints(clauses),
    workers:[{name:'author', task:'按共享需求完整实现所有授权文件，逐项自测并核对交付范围。集成必验由运行时执行。',files:[...scope]}],
  }
}

// Without an explicit workload estimate the coordinator retains the plan.
// A hint can schedule only the caller's exact file set. It never supplies a
// task, executable, acceptance threshold, provider or permission.
type EffortHint = { file:string; lines:number; independent:boolean }
export function interfacePlan(scope:readonly string[], estimates:readonly EffortHint[],
  mode: Writers, requirePeers:boolean, capacity:number) {
  if (mode === 'open' || requirePeers || scope.length < 1 || scope.length > 5 ||
      estimates.length !== scope.length || new Set(scope).size !== scope.length ||
      scope.some(name => !estimates.some(e=>e.file===name) || name.length>172) ||
      estimates.some(e => !e.independent || !Number.isSafeInteger(e.lines) || e.lines<1 || e.lines>100000)) return
  const sorted = [...estimates].sort((a,b)=>b.lines-a.lines)
  const total = sorted.reduce((n,e)=>n+e.lines,0)
  // Conservative region for independently testable work, not a universal
  // cost crossover. Avoid paying for additional writers around a single
  // dominant file. Reserve one slot for an overlapping independent reviewer.
  const slots = Math.min(4,scope.length,Math.max(1,capacity-1))
  const count = mode === 'auto'
    ? total < parallelLines || sorted[0].lines*2>total ? 1 : Math.min(slots,Math.floor(total/linesPerWriter))
    : mode
  if (!Number.isInteger(count) || count < 1 || count > scope.length) return
  const bins = Array.from({length:count},()=>({lines:0,files:[] as string[]}))
  for (const row of sorted) {
    const bin = bins.reduce((a,b)=>a.lines<=b.lines?a:b)
    bin.lines += row.lines
    bin.files.push(row.file)
  }
  const workers = bins.map(({files},i)=>({
    name:count === 1 ? 'author' : 'author'+(i+1),
    task:'按原文完整实现所分模块的全部基础与扩展要求，核对公共规则和外部调用关系，实测公开契约并补测边界。集成必验由运行时执行。',
    files,
  }))
  const criteria = scope.map(name=>'逐项落实 '+name+' 的全部接口、基础与扩展要求，包括异常与边界，独立核对实测输入和对应结果')
  criteria.push('按原文核对跨模块与公共要求、集成行为、交付范围及复杂度，未写在接口示例中的要求同样必须满足')
  return {workers,constraints:constraints(criteria)}
}
