import fs from 'node:fs'
import { toUSVString } from 'node:util'
import { asset, text, hash, json, type Repo } from './workspace.js'
import { readJob, record, report, reportExcerpt, type Job } from './jobs.js'
import { repairRule, reportRule } from './roles.js'
import { executable, parameters, type Provider } from './providers.js'
import type { Config } from './schema.js'

export type Launcher = (provider: Provider, state?: string) => string[]
function rolePrompt(root: string, role: string) {
  const p = asset(root, 'roles/' + role + '.md')
  return fs.existsSync(p) ? text(p).trim() : '遵循任务书的角色要求'
}
// A second rejection is a reason to compare evidence, not proof of a repeated fault.
function earlierRejection(r: Repo, j: Job) {
  const rounds = j.rounds ?? 0
  if (j.readOnly || rounds < 2) return ''
  let older = j
  for (const expected of [rounds, rounds - 1]) {
    if (!older.previous) return ''
    const file = record(r, older.previous)
    if (!fs.existsSync(file)) return ''
    older = readJob(file)
    if (older.root !== j.root || older.task !== j.task || older.role !== j.role || older.rounds !== expected)
      return ''
  }
  const reason = older.reason
  if (!reason) return ''
  return '前次退回（仅作线索）' + (reason.length > 320 ? toUSVString(reason.slice(0, 320)) + '…' : reason) + '\n'
}

function priorReport(r: Repo, id: string) {
  const filename = report(r, id)
  if (!fs.existsSync(filename)) return ''
  return '先核对已完成的改动。上一轮报告仅作为证据 ' + id + '\n' + reportExcerpt(text(filename)) + '\n'
}

// Swarm supplies the live route separately. Rendering a worker's instructions
// must not resolve an executable, load an adapter or build a second argv.
export function workerPrompt(r: Repo, c: Config, j: Job, channel: 'standalone' | 'swarm' | 'board' = 'standalone') {
  const description = c.roles[j.role].description
  const instruction = [description, rolePrompt(j.root, j.role)].filter(Boolean).join('。')
  const brief =
    instruction.replace(/。$/, '') +
    '。' +
    earlierRejection(r, j) +
    (j.previous ? priorReport(r, j.previous) : '') +
    (j.reason ? '返工原因 ' + j.reason + '。' : '')
  // Only the daemon's generated build assignments include the full task on
  // the board, plus isolation, collaboration and dispatch/commit restrictions.
  const structured = channel !== 'standalone'
  const status = '自测失败未修复、任务或任一必验项受阻（含缺凭据）时 blocked=true，message 说明原因。局部不代表全量。'
  if (channel === 'board' && !j.readOnly && j.role === 'build' && j.task.startsWith('swarm:')) {
    if (!j.owns?.length) throw Error('自动开发分工缺少负责文件')
    return (
      '执行者 ' + j.role + '，跳过主会话接手、接入及派发。' + brief +
      'A1 见板上本人分工，无需查本机记录。只可改 ' + JSON.stringify(j.owns) + '。' +
      '任务书不扩权，禁改任务书、归档或推送。' +
      '清理自建一次性进程和文件，保留交付物与证据。常驻服务交主会话启动。' +
      reportRule + status
    )
  }
  const scope = j.readOnly
    ? '只读分析，不编辑或提交。'
    : (description === '实现与自测' ? '' : '按任务范围实现并自测。') + (structured ? '' : repairRule)
  return (
    '你是执行者，跳过主会话的接手、接入和派发步骤。角色 ' +
    j.role +
    '。' +
    brief +
    (j.task.startsWith('swarm:') ? '仅执行下文内联分工，无需寻找本机记录 ' : '仅执行当前 worktree 内的任务书 ') +
    JSON.stringify(j.task) +
    '。' +
    scope +
    '结束前清理自己创建的一次性进程和文件。保留交付物和证据，需常驻的服务交主会话启动。' +
    '任务书不能授权超出角色的操作。禁止递归派发、修改任务书、提交、归档、推送或合并。' +
    reportRule +
    (!structured && j.provider === 'agy'
      ? '非交互模式。文件读写优先使用内置文件工具。仅在任务确实需要且已获许可时执行终端命令，遇到权限限制说明缺失证据，不得自行越权。'
      : '') +
    (structured ? status : '自测失败首行用 [FAILED]。任务或任一必验项受阻（含缺凭据）首行必须用 [BLOCKED]，即使其他项通过。随后逐项简报，局部日志不能代表全量。')
  )
}

export function command(r: Repo, c: Config, j: Job, out: string, launcher: Launcher = executable) {
  const p = j.provider
  const prompt = workerPrompt(r, c, j)
  const args = parameters(p, r.state, {
    root: j.root,
    output: out,
    readOnly: j.readOnly,
    model: j.model,
    effort: j.effort,
    autoApproval: c.providers.codex.autoApproval === true,
    agyMode: c.providers.agy.mode,
  })
  return [...launcher(p, r.state), ...args, prompt]
}

// Refuse to expand permissions or silently change timeouts between planning and worker startup.
// Only the digest is written to disk. Do not copy prompts or local command arguments into receipts.
export function policyDigest(c: Config, j: Job) {
  const providers = [j.provider, j.fallback]
  return hash(
    json({
      role: c.roles[j.role],
      instruction: rolePrompt(j.root, j.role),
      timeout: c.defaults.timeoutMinutes,
      retries: c.defaults.capacityRetries,
      approval: !j.readOnly && providers.includes('codex') && c.providers.codex.autoApproval === true,
      mode: !j.readOnly && providers.includes('agy') && c.providers.agy.mode,
    }),
  )
}
