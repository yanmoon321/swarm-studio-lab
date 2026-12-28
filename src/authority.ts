import { workerId } from './actor.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { config } from './config.js'
import { file, records, isTaskPath, hash, json, locked, parse, save, type Repo } from './workspace.js'
import { thresholds } from './size.js'
import type { WriteIntent } from './write-intent.js'

// Each observed request binds to a goal. New messages can resume that goal.
// Keep only digests of the rationale and paths, never prompts or file contents.
type Plan = { goal: string; work: string; reason: string; files: string[]; areas: string[] }
type Goal = { revisions: Plan[]; touched: string[]; writes: number }
type Ledger = {
  root: string
  current?: string
  pending?: Plan
  turns: Record<string, string>
  goals: Record<string, Goal>
}
const dst = (r: Repo, key: string) => file(r.state, 'assessments/' + key + '.json')
const pathId = (p: string) => hash(process.platform === 'win32' ? p.toLowerCase() : p)
const digest = (v: string) =>
  hash(
    v
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{P}]/gu, ''),
  )
function read(r: Repo, key: string): Ledger {
  const target = dst(r, key)
  if (!fs.existsSync(target)) return { root: hash(r.root), turns: {}, goals: {} }
  const state: Ledger = parse(target)
  if (state.root !== hash(r.root)) throw Error('请使用当前工作树的会话编号')
  return state
}
export function coordinationPath(name: string) {
  if (name.toLowerCase() === records.backlog || isTaskPath(name)) return true
  return /^(?:\.agent-workflow\/(?:roles\/.+\.md|config\.yaml|runtime\/local\.yaml)|AGENTS\.md|CLAUDE\.md|(?:(?:docs?|workflow)\/)?(?:HANDOFF|BACKLOG)\.md|(?:.+\/)?handoff\/[^/]+\.md|(?:.+\/)?changes\/.+\.(?:md|yaml))$/i.test(
    name,
  )
}
const example = (key: string) =>
  'agent-workflow assess ' + key + ' direct "目标" "具体改动" "能一起验证的理由" 文件1 [文件2...]'
// Reject empty, copied or circular labels. Only the coordinator can judge meaning.
function placeholder(value: string) {
  const claim = value
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[。!.,]+$/, '')
    .replace(/^(?:我(?:觉得|认为)|这)?(?:属于|只是|是)?(?:一个|个)?/, '')
    .replace(/^(?:不可拆分|indivisible):/i, '')
  return (
    !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(claim) ||
    /^(?:<.*>|待填.*|目标|预计工作|具体改动|能一起验证的理由|理由|小(?:改动?|需求|任务)|很?简单(?:修改)?|直做|同上|自己更快|主会话更快|直接[改做]|无需派发|(?:a|justa)?(?:small|trivial|minor|simple)(?:task|fix|change)?|direct|todo|n\/a|test|easy)$/i.test(
      claim,
    )
  )
}
export function assess(r: Repo, args: string[]) {
  if (workerId()) throw Error('执行者不得代替主会话判断规模')
  const [key, mode, goal, work, reason, ...names] = args.map((x) => x.trim())
  if (!/^[a-f0-9]{24}$/.test(key) || !['direct', 'extend'].includes(mode) || !names.length)
    throw Error(example('<会话编号>'))
  const facts = [goal, work, reason]
  if (facts.some(placeholder) || new Set(facts.map(digest)).size !== facts.length)
    throw Error('请具体说明目标、预计工作和独立性判断，不能只写“小需求”或重复模板')
  const files = new Set<string>()
  const areas = new Set<string>()
  for (const name of names) {
    if (/[*?<>|]/.test(name) || /[\\/]$/.test(name)) throw Error('请按实际改动列出文件')
    const full = file(r.root, name)
    const st = fs.lstatSync(full, { throwIfNoEntry: false })
    if (st && !st.isFile()) throw Error('请列出文件，不能声明整个目录')
    const rel = path.relative(r.root, full).split(path.sep).join('/')
    if (rel.toLowerCase().startsWith('.agent-workflow/runtime/')) throw Error('不能直接编辑运行记录')
    files.add(pathId(rel))
    areas.add(pathId(path.posix.dirname(rel)))
  }
  const decision = {
    goal: digest(goal),
    work: digest(work),
    reason: digest(reason),
    files: [...files],
    areas: [...areas],
  }
  locked(r.state, () => {
    const state = read(r, key)
    const prior = state.goals[decision.goal]
    if (mode === 'extend') {
      if (!prior || state.current !== decision.goal) throw Error('请沿用当前目标原文重新评估')
      const last = prior.revisions.at(-1)!
      if (last.work === decision.work || last.reason === decision.reason)
        throw Error('新增范围需写清额外工作以及仍可一起完成的具体理由')
    } else if (prior && decision.files.some((f) => !prior.revisions.at(-1)!.files.includes(f))) {
      throw Error('同一目标不能重置范围。补充工作和理由，用 extend 或派发')
    }
    if (prior) {
      const old = prior.revisions.at(-1)!
      decision.files = [...new Set([...old.files, ...decision.files])]
      decision.areas = [...new Set([...old.areas, ...decision.areas])]
    }
    // A wide scope triggers a second look, never mandatory delegation by file count.
    const { maxFiles = thresholds.maxFiles, maxCriteria = thresholds.maxCriteria } = config(r).guards
    const criteria = new Set(work.match(/\bA\d+\b/gi)?.map((s) => s.toUpperCase()))
    const broad = maxFiles && decision.files.length >= maxFiles && decision.areas.length > 1
    if (
      (broad || (maxCriteria && criteria.size >= maxCriteria)) &&
      !/^(?:不可拆分|Indivisible)[：:]\s*\S.{3,}/i.test(reason)
    )
      throw Error(
        '范围涉及多个目录或多项验收，请重新判断。独立任务优先通过 Swarm 并行派发。同一局部改动可在理由写“不可拆分：具体关联和共同验证方式”后直做。',
      )
    // Consume on the host's next write, where the actual turn ID is known.
    state.pending = decision
    save(dst(r, key), json(state))
  })
  console.log('已登记，按本目标预计范围执行并验证。')
}

export function coordinate(r: Repo, intent: WriteIntent) {
  const { key, turn } = intent
  const paths = intent.paths.filter((p) => !coordinationPath(p))
  if (intent.mixed || !paths.length) return '未取得明确的项目内写入路径，请使用可报告目标路径的文件工具。'
  if (paths.some((p) => p.toLowerCase().startsWith('.agent-workflow/runtime/')))
    return '请通过派发命令维护运行记录。'
  const state = read(r, key)
  const bound = turn ? state.turns[turn] : state.current
  const pending = state.pending
  const goal = pending?.goal ?? bound
  const current = goal && state.goals[goal]
  const decision = pending ?? (current && current.revisions.at(-1))
  const ids = paths.map(pathId)
  const delegate = r.host === 'claude'
    ? '大任务由主会话写好任务书，再用原生 Agent 工具派给子代理，提示词单独一行写“任务书：' + records.tasks +
      '/名称.md”。禁止再启动 claude CLI。遵守角色配置，耦合部分交同一执行者。无需询问用户。'
    : '大任务由主会话自动派发。各平台已授权的开发任务优先用 agent-workflow delegate "完整目标、边界和验收" --write --host ' +
    (r.host ?? '<当前平台>') +
    ' 启动 Swarm，无需用户写任务书。Swarm 不可用或角色配置不兼容时，原生调用单独一行写“任务书：' +
    records.tasks +
    '/名称.md”，外部调用用 agent-workflow run build <任务书> --host ' +
    (r.host ?? '<当前平台>') +
    ' --wait。遵守角色配置，耦合部分交同一执行者。无需询问用户。'
  if (turn && bound && pending && pending.goal !== bound) {
    delete state.pending
    save(dst(r, key), json(state))
    return '同一请求不能另换目标重置记录。沿用原目标 extend 或派发。' + delegate
  }
  if (!goal || !decision)
    return '主会话须先判断整个需求的规模。' + delegate + ' 小改由主会话自行执行 ' + example(key) + ' 后重试。'
  if (ids.some((f) => !decision.files.includes(f)))
    return (
      '超出本次判断的文件范围。' +
      delegate +
      ' 如仍属原目标，请用 ' +
      example(key).replace(' direct ', current ? ' extend ' : ' direct ') +
      '，沿用原目标，说明新增工作和理由。'
    )
  const entry = (state.goals[goal] ??= { revisions: [], touched: [], writes: 0 })
  if (pending) {
    if (!entry.revisions.length || json(entry.revisions.at(-1)) !== json(pending))
      entry.revisions.push(pending)
    delete state.pending
  }
  state.current = goal
  if (turn) state.turns[turn] = goal
  entry.touched = [...new Set([...entry.touched, ...ids])]
  entry.writes++
  save(dst(r, key), json(state))
  return undefined
}
