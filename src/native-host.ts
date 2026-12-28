import type { Host } from './host-context.js'
import { records } from './workspace.js'

// Claude Code launches subagents itself, with the login, permissions and
// progress view of the current session. A second claude CLI has none of them.
// A plain terminal has no such tool, so --host claude alone is not enough.
export function insideClaude(host?: Host) {
  return (host ?? 'claude') === 'claude' && !!(process.env.CLAUDECODE || process.env.CLAUDE_CODE_SESSION_ID)
}

export const nativeOnly =
  '当前就在 Claude Code 会话中，由 Claude 承担的分工请直接用原生 Agent 工具派子代理，不再启动 claude CLI。' +
  '需要其他平台协作时用 --platform 指定，例如 --platform codex。'

export function assertExternal(provider: string, host?: Host, member = '') {
  if (provider === 'claude' && insideClaude(host)) throw Error((member ? '@' + member + ' ' : '') + nativeOnly)
}

const taskLine = '“任务书：' + records.tasks + '/名称.md”'
export const claudeRule =
  '由 Claude 承担的分工直接用原生 Agent 工具派子代理，禁止再启动 claude CLI，也不用 delegate、swarm 或 run 派给 claude。' +
  '实现用可写子代理，主会话先按 agent-workflow template TASK 写好任务书，提示词单列' + taskLine + '。' +
  '调研用 Explore。独立验收另派 Explore，单列“角色：review”和同一任务书。文件不重叠的分工在同一条消息并行派发。' +
  '仅当角色配置或用户指定了其他平台时，才对该平台执行 agent-workflow delegate "完整目标、授权边界和验收要求" --platform <平台名> --host claude，已授权开发追加 --write。'
export const claudeCometRule =
  '只在用户指定 Comet 或续接该变更时走官方流程。Shape 确认后，由主会话按官方任务领取与回报，Native Build 需要分工时用原生子代理实现，再按返回的 Verify 任务复核全部验收项。用户确认、归档与 Git 交付遵循官方规则。'
