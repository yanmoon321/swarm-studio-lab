import * as fs from 'node:fs'
import { checkSize } from './size.js'
import { parseBrief, type Brief } from './brief.js'
import { type Repo, file, git, hash, json, text } from './workspace.js'
import type { Config } from './schema.js'

// Generated assignments live with their board, including during a later linked review.
export function taskFile(r: Repo, task: string) {
  return /^swarm:[a-f0-9-]{36}\/[a-z][a-z0-9_-]{0,31}\.md$/.test(task)
    ? file(r.state, 'swarm/' + task.slice(6))
    : file(r.root, task)
}

export function baseline(r: Repo, task: string, source = text(taskFile(r, task))) {
  return taskBaselines(r)(task, source)
}

// A single synchronous batch shares a Git observation, never the task text.
// Callers take a new observation at each dispatch, execution and publication barrier.
export function taskBaselines(r: Repo) {
  // --revs-only returns no revision before the first commit. A detached HEAD
  // prints HEAD itself. Ambiguous refs can omit the second line entirely.
  const revision = git(r.root, 'rev-parse', '--revs-only', 'HEAD', '--symbolic-full-name', 'HEAD')
  const [oid, ref, extra] = revision.split(/\r?\n/)
  if (extra !== undefined || (oid && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid)))
    throw Error('无法确认当前 Git 基线')
  const branch =
    ref === 'HEAD'
      ? ''
      : ref?.startsWith('refs/heads/')
        ? ref.slice('refs/heads/'.length).trim()
        : git(r.root, 'branch', '--show-current')
  return (task: string, source = text(taskFile(r, task))) => hash(json([source, oid || 'unborn', branch]))
}

function references(r: Repo, task: Brief) {
  const visited = new Set<string>()
  const refs: string[] = []
  const parsed: Brief[] = []
  function visit(brief: Brief, depth: number) {
    for (const name of brief.links) {
      const target = file(r.root, name)
      if (visited.has(target)) continue
      if (depth >= 5 || visited.size >= 20 || fs.statSync(target).size > 1_000_000)
        throw Error('任务书引用超出范围')
      visited.add(target)
      const raw = text(target)
      const nested = parseBrief(raw)
      refs.push(raw)
      parsed.push(nested)
      visit(nested, depth + 1)
    }
  }
  visit(task, 0)
  return { refs, parsed }
}

export function checkTask(
  r: Repo,
  c: Config,
  source: string,
  advise?: (message: string) => void,
  readOnly = false,
) {
  const task = parseBrief(source)
  if (
    !task.text.trim() ||
    (!readOnly && /<(?:可观察的完成条件|相对文件路径|[^<>\n]*填写[^<>\n]*)>/.test(task.text)) ||
    task.text.includes('<可观察的完成条件>')
  )
    throw Error('请先填写任务书')
  if (c.preferences.strictEvidence && !task.ids.length) throw Error('请在任务书中列出 A 编号验收项')
  if (readOnly) return { ...task, refs: [] }
  if (task.exampleOwns && !task.owns.length) throw Error('请在代码示例外明确负责路径')
  const { refs, parsed } = references(r, task)
  if (advise || c.guards.maxCriteria || c.guards.maxFiles) {
    const note = checkSize(task, c, parsed)
    if (note) advise?.(note)
  }
  return { ...task, refs }
}
export function checkReferences(r: Repo, source: string, expected: string, config?: Config) {
  const { refs } = config ? checkTask(r, config, source) : references(r, parseBrief(source))
  if (hash(json(refs)) !== expected) throw Error('任务引用已变化')
}
