import fs from 'node:fs'
import { constraints } from './swarm-contract.js'
import { disjoint, ownership } from './ownership.js'
import { file, type Repo } from './workspace.js'
import { safeRelativePath } from './swarm-work.js'
import type { Member } from './swarm-build.js'
import type { Config } from './schema.js'

type Writers = NonNullable<Config['roles'][string]['swarmWriters']>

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
      mode === 'auto' && !peers ? '主会话允许 1 至 6 名开发作者。先估计实现规模和耦合度。短任务或紧耦合任务集中给一人，约 600 行以上且职责独立时才并行。用户指定人数或协作要求优先。' : '',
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
export function directPlan(scope: string[], document: string, inventory: string) {
  if (!scope.length || scope.length > 6 || Buffer.byteLength(document) > 4096) return
  const view = new Map<string,string>(JSON.parse(inventory))
  if (!scope.every(p => view.has(p) && document.includes(p))) return
  const sourceLines = scope.reduce((n,p) => n + view.get(p)!.split('\n').length, 0)
  if (sourceLines > 240) return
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
    clauses.push('按共享需求原文第 ' + ref + ' 行的全部条件逐项验证，给出可复现的输入或检查依据')
    heading = undefined
  }
  if (heading !== undefined || !clauses.length) return
  return {
    constraints:constraints(clauses),
    workers:[{name:'author', task:'按共享需求完整实现所有授权文件，逐项自测并核对交付范围。集成必验由运行时执行。',files:[...scope]}],
  }
}
