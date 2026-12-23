import { constraints, coverage } from './swarm-contract.js'
import { safeRelativePath } from './swarm-work.js'
import { integerTarget } from './swarm-probe.js'
import type { Activity, Entry } from '../web/protocol.js'

type Post = Extract<Activity, { type: 'post' }>
const header = '共同约束\n'

// Index existing posts when their full text is in context. A recovered run
// has only recent messages and still needs the original negotiation excerpts.
export function collaborationEvidence(rows: Entry[], indexed = false) {
  const members = new Set(rows.flatMap(e => e.type === 'receipt' ? [e.name] : []))
  const notes: string[] = []
  for (const name of members) {
    const sent = rows.flatMap(e => e.type === 'post' && e.from === name &&
      e.to.some(n => n !== name && members.has(n)) ? [e] : [])
    const reads = rows.flatMap(e => e.type === 'seen' && e.name === name ? [[e.seq, e.through]] : [])
    const firstWrite = rows.find(e => e.type === 'work' && e.name === name && e.kind === 'write')
    const idle = rows.findLast(e => e.type === 'idle' && e.name === name)
    const outcomes = rows.flatMap(e => e.type === 'work' && e.name === name &&
      (e.kind === 'result' || e.kind === 'error') ? [[e.seq, e.kind, e.detail.slice(0, 120)]] : [])
    const report = rows.findLast(e => e.type === 'post' && e.from === name && !e.to.length &&
      idle && e.seq > idle.seq)
    const lastWrite = indexed && rows.findLast(e => e.type === 'work' && e.name === name && e.kind === 'write')
    const samples = sent.filter((_, i) => i === 0 || i === sent.length - 1)
    const limit = indexed ? 16 : 4
    notes.push(JSON.stringify({
      name, firstWrite: firstWrite?.seq, idle: idle?.seq,
      ...(lastWrite && lastWrite !== firstWrite ? { lastWrite: lastWrite.seq } : {}),
      ...(outcomes.length ? { outcomes: outcomes.slice(-4) } : {}),
      report: report?.type === 'post' ? indexed ? report.seq : report.message.slice(0, 480) : undefined,
      reads: reads.length > limit ? [reads[0], ...reads.slice(1 - limit)] : reads,
      direct: sent.length,
      samples: indexed ? samples.map(e => e.seq)
        : samples.map(e => ({ seq: e.seq, to: e.to, excerpt: e.message.slice(0, 240) })),
    }))
  }
  return notes.length ? [
    indexed
      ? '协作事件序号，samples 和 report 对应板上首尾定向发言和末次报告。reads 摘录 [读取事件, 读到的消息]，firstWrite/lastWrite 为观测写入，idle 为末次结束。核实反馈内容与时序，已读不等于同意，自述或退出码不能证明覆盖。'
      : '原轮协作事件摘录，数字为事件序号，reads 为 [读取事件, 读到的消息]，firstWrite 为首次观测写入，idle 为最后结束。已读不等于同意。outcomes 为最近命令结果，report 为成员自述，单凭自述或退出码不能推定测试覆盖。',
    ...notes,
  ] : []
}

// Only direct changes are known. No inferred dependency can excuse a check.
export function impactBrief(changes: string[]): string {
  const visible = changes.filter(p => p.length <= 120 && /^[\p{L}\p{N}_. /-]+$/u.test(p) && safeRelativePath(p)).slice(0, 16)
  const delta = changes.length
    ? '与上次候选相比，直接变动 ' + changes.length + ' 个路径' +
      (visible.length ? ' ' + JSON.stringify(visible) : '') +
      (changes.length > visible.length ? '，部分路径省略，须核对完整差异' : '')
    : '交付文件相对上次候选无变化，仍须核对未解决的问题和新要求'
  return delta + '。只沿用仍适用的分析，优先复核变动及上下游影响。旧结论不计证，本轮完整复测全部约束与必验项。'
}

// Accept a contract only from the daemon's coordinator event. A member's
// post, pasted transcript or late user reply cannot replace the original.
export function sharedRules(post: Post) {
  if (post.from !== 'coordinator' || post.intent !== 'info' || post.to.length || !post.message.startsWith(header))
    return
  const rows = post.message.slice(header.length).split('\n')
  return constraints(rows.map((row, i) => {
    const prefix = 'K' + (i + 1) + ' '
    if (!row.startsWith(prefix)) throw Error('共同约束编号不连续')
    return row.slice(prefix.length)
  }))
}

// This is a declared test obligation in the coordinator's sequenced contract.
// Do not promote mentions of precision in a user message or a worker's post.
export const exactIntegerTag = '[精确大整数]'
export const needsExactInteger = (rules: string[]) => rules.some(r => r.startsWith(exactIntegerTag))

// Existing K records remain plain strings. The coordinator binds the machine
// check to public exports and concrete paths, never a peer's sample or an ID.
export function integerTargets(rules: string[], allowed: string[]) {
  return rules.filter(r => r.startsWith(exactIntegerTag)).map(rule => {
    try {
      const spec = integerTarget.parse(JSON.parse(rule.slice(exactIntegerTag.length)))
      if (!spec.module.endsWith('.cjs') || !safeRelativePath(spec.module) || !allowed.includes(spec.module) ||
          new Set(spec.paths).size !== spec.paths.length) throw Error()
      return spec
    } catch {
      throw Error('精确大整数约束须指定已分配的 .cjs 模块与不重复的公开字段点路径，请重新规划')
    }
  })
}

export function needsModuleProbe(files: string[][], nodeScript: boolean) {
  return nodeScript && new Set(files.flat().filter(p => p.endsWith('.cjs'))).size >= 2
}

export function reviewInstructions(rules: string[], probe?: string) {
  const ids = rules.map((_, i) => 'K' + (i + 1)).join('、')
  const prompt = [
    '独立推导跨模块反例再实测，查状态归属、合法组合及边界。按精度和舍入规则逐项断言调用方读到的累计值、中间值和抵消后小值。已知误差须有可重放反例。合法输入失精不得以披露限制代替修复，类型硬冲突报受阻。缺陷附复现定向退回，禁改实现。',
    '通过时 checks 覆盖 ' + ids + '。id 用原编号，passed 布尔值。单行短写 expected 预期、observed 实测（各≤300字）、method 独立方法和具体输入（≤180字）。值或等式优先，勿只写通过或抄约束。系统自动附表，message 仅结论与必要交付依据。退回或受阻可用空 checks。'
  ]
  if (probe) prompt.push(probe)
  return prompt.join('\n')
}

// Resolve explicit evidence paths against platform receipts only. Never infer
// an owner from prose, a basename, a prefix, or a member's claimed scope.
export function repairTargets(to: string[], writers: Map<string, { owns?: string[] }>) {
  if (to.some(t => t.replace(/^@+/, '') === 'all')) throw Error('按文件返工时不能同时广播')
  return [...new Set(to.map(target => {
    if (!target.startsWith('file:')) return target.replace(/^@+/, '')
    const path = target.slice(5)
    const matches = [...writers].filter(([, j]) => j.owns?.includes(path))
    if (matches.length !== 1) throw Error('返工文件无唯一在场负责人，需重新分工 ' + path)
    return matches[0][0]
  }))]
}

export function verifiedReply(result: string, rules: string[], verify: () => void,
  writers?: Map<string, { owns?: string[] }>) {
  const reply = JSON.parse(result)
  if (writers && reply.to.some((t: string) => t.startsWith('file:'))) {
    reply.to = repairTargets(reply.to, writers)
    return JSON.stringify(reply)
  }
  if (reply.blocked || reply.to.length) return result
  verify()
  if (!rules.length) return result
  reply.message = reply.message.trimEnd() + '\n' + coverage(rules, reply.checks)
  delete reply.checks
  return JSON.stringify(reply)
}
