import { existsSync } from 'node:fs'
import { config } from './config.js'
import { workerId, childSession } from './actor.js'
import { handoffHint } from './handoff.js'
import { active, byStart, jobs, pending as isPending } from './jobs.js'
import { hook } from './document-session.js'
import { launchError } from './native.js'
import { type Host } from './host-context.js'
import { launchTools, observed, shells, toolNames } from './hosts.js'
import { locked, swarmBinary, type Repo } from './workspace.js'
import { type Config } from './schema.js'
import { covers, pendingConflict } from './ownership.js'
import { sessionKey, shellCommand, toolArguments, toolName, writeIntent } from './write-intent.js'
import { coordinate, coordinationPath } from './authority.js'
import { repairRule, reportRule, rolePolicy } from './roles.js'
import { detected } from './providers.js'
import { cometRule } from './managed-instructions.js'
import { claudeCometRule, claudeRule } from './native-host.js'

// SessionStart and ensure share this briefing. The skill routes to details on demand.
const planRule =
  '主会话按完整目标分工。简单只读直做，小改先 assess，扩围复评。大任务按角色派发，禁止拆小或事后补派。明确共享文件归属，每份文件指定唯一负责人，能并行就同时派发。'
const rule = [
  planRule,
  '仅在 Swarm 不可用或角色配置不兼容时沿用常规派发。原生可写或权限未知时单列“任务书：docs/workflow/tasks/名称.md”，非默认角色另列“角色：角色名”。普通外部写入独占工作树，agent-workflow run build docs/workflow/tasks/feature.md --host <当前平台> --wait，每 20 分钟查看运行检查，复验通过后执行 agent-workflow done 编号。',
  cometRule,
].join(' ')

const delegateRule = '各平台的主会话决定使用子代理时，优先自行执行 agent-workflow delegate "完整目标、授权边界和验收要求" --host <当前平台> 启动 Swarm，已授权开发追加 --write，只读不加。--host 填主会话所在平台。按角色配置自动分配不同平台。用户临时指定混合成员时重复传 --platform 平台名。不要重复启动原生子代理，不要求用户准备任务书或运行命令。等待协作与复验结果，核对证据并处理待复查项。'
export const workerRule = '你是执行者，只执行收到的分工，跳过主会话的接手、接入与派发步骤。Swarm 成员按消息板分工，有 swarm_post 和 swarm_read 工具时直接收发，也可按本轮说明用命令收发或在回执 to 点名。禁止递归派发。'
export function briefing(r: Repo, c: Config, includePending = true) {
  const route = rolePolicy(c, 'build').platform
  const claude = r.host === 'claude'
  const available = detected(r.state).filter((id) => !claude || id !== 'claude')
  const current = includePending ? jobs(r).filter((j) => j.root === r.root && isPending(j)) : []
  const newest = current.sort(byStart).at(-1)
  return [
    ...(claude
      ? [claudeRule, planRule + ' ' + claudeCometRule]
      : [
          available.length && existsSync(swarmBinary)
            ? delegateRule.replace('<当前平台>', r.host ?? '<当前平台>') : '',
          r.host ? rule.replaceAll('<当前平台>', r.host) : rule,
        ]),
    r.host ? 'run、retry、config 带 --host ' + r.host + '，仅临时指定用 --platform。' : '',
    handoffHint(r, c),
    '按需读 agent-workflow 技能。',
    '可用外部 CLI ' + (available.join(', ') || '未发现') + '。build 执行平台 ' + route +
      (claude && route === 'claude' ? '（原生子代理）' : '') + '。',
    ...['build', 'research'].flatMap((role) => c.roles[role]?.swarmPlatforms
      ? ['Swarm ' + role + ' 成员按顺序使用 ' + c.roles[role].swarmPlatforms!.join('、') + '。'] : []),
    ...(process.platform === 'win32' ? ['Windows 命令可用 agent-workflow.cmd。'] : []),
    newest
      ? '本工作树未结 ' + current.length + ' 项，最近 ' + newest.id + '。先查 agent-workflow status --pending，避免重复派发。'
      : '',
  ]
    .filter(Boolean)
    .join('\n')
}
function context(h: Host, s: string) {
  switch (h) {
    case 'agy':
      return { injectSteps: [{ systemMessage: { systemMessage: s } }] }
    case 'copilot':
      return { additionalContext: s }
    case 'cursor':
      return { additional_context: s }
    case 'kiro':
      return s
    case 'opencode':
      return { context: s }
    default:
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: s } }
  }
}
function deny(h: Host, reason: string) {
  switch (h) {
    case 'agy':
    case 'gemini':
      return { decision: 'deny', reason }
    case 'copilot':
      return { permissionDecision: 'deny', permissionDecisionReason: reason }
    case 'cursor':
      return { permission: 'deny', user_message: reason, agent_message: reason }
    case 'opencode':
      return { deny: reason }
    case 'kiro':
      return { block: reason }
    default:
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: reason,
        },
      }
  }
}
export function hostHook(r: Repo, c: Config | undefined, h: Host, i: any, legacy = false) {
  // Standard read hooks need no provider discovery. Never skip legacy confirmation or write validation.
  const settings = () => (c ??= config(r, launchTools(h).includes(toolName(i)) ? h : undefined))
  const ev = String(
    i.hook_event_name ?? i.hookEventName ?? i.eventName ?? i.event ?? i.trigger ?? '',
  ).toLowerCase()
  if (legacy && (ev === 'pretooluse' || ev === 'beforetool'))
    i = { ...i, hook_event_name: 'PreToolUse', tool_name: toolName(i), tool_input: toolArguments(i) }
  const child = childSession(i)
  const external = workerId()
  const worker = !!external || child
  if (ev === 'sessionstart' || ev === 'agentspawn') {
    settings()
    // External workers already receive role-specific instructions in their invocation.
    if (external) {
      const member = process.env.AGENT_WORKFLOW_SWARM_MEMBER
      return context(h, (member ? '你是 Swarm 的 @' + member + '，遵循本轮角色和权限。' : '') + workerRule)
    }
    if (child) return context(h, workerRule + repairRule + reportRule)
    try {
      observed(r, h)
    } catch {
      /* A read-only checkout can still receive instructions. */
    }
    const prior = legacy ? (hook(r, settings(), i) as any)?.hookSpecificOutput?.additionalContext : ''
    const key = sessionKey(r, h, i)
    return context(
      h,
      [
        briefing(r, settings()),
        '小改用 agent-workflow assess ' + key + ' direct "目标" "预计工作" "理由" 文件...。',
        prior,
      ]
        .filter(Boolean)
        .join('\n'),
    )
  }
  if (ev === 'pretooluse' || ev === 'beforetool') {
    const name = toolName(i)
    if (launchTools(h).includes(name)) {
      if (worker) return deny(h, '执行者不得递归派发。请向主会话报告依赖。')
      if (!legacy && h === 'codex' && existsSync(swarmBinary) &&
          detected(r.state).includes(rolePolicy(settings(), 'build').platform))
        return deny(h, (delegateRule + cometRule).replaceAll('<当前平台>', h))
      const reason = launchError(r, settings(), h, i)
      if (reason) return deny(h, reason)
      if (!legacy) return {}
    }
    const shell = shells.includes(name)
    if (
      shell &&
      worker &&
      /(?:^|[;&|\r\n])\s*(?:&\s*)?(?:["']?[^\s"']*[\\/])?["']?agent-workflow(?:\.cmd|\.ps1)?["']?\s+(?:delegate|swarm(?!-(?:post|read)\b)|run|retry|assess|record|history\s+add|index\s+(?:set|sync|retire|connect-comet)|notes\s+(?:set|--set|--connect))\b/i.test(
        shellCommand(toolArguments(i)),
      )
    )
      return deny(h, '执行者不得递归派发或替主会话判断规模、维护项目记录。')
    if (toolNames.includes(name) || shell) {
      const intent = writeIntent(r, h, i, shell)
      if (intent.skip) return legacy ? hook(r, settings(), i) : {}
      settings()
      const reason = locked(r.state, () => {
        const history = jobs(r)
        const running = history.filter((j) => j.root === r.root && active(j))
        const id = workerId()
        if (id) {
          const job = running.find((j) => j.id === id)
          if (!job) return '执行身份未关联当前工作树中运行的任务。'
          if (job.readOnly) return '此任务只读，请返回核查结果。'
          if (!job.owns?.length) return
          const { paths, external, mixed } = intent
          const scope = job.directories ? job : job.owns
          if (external || mixed || !paths.length || paths.some((p) => !covers(scope, p)))
            return '写入超出任务书的文件归属，请向主会话报告依赖。'
          return
        }
        const job = running[0]
        if (job)
          return (
            '本工作树有' +
            (job.readOnly ? '只读' : '写入') +
            '任务 ' +
            job.id +
            '。先运行 agent-workflow wait ' +
            job.id +
            '，再核对改动。'
          )
        if (intent.external || (!intent.mixed && intent.paths.length && intent.paths.every(coordinationPath)))
          return
        const review = pendingConflict(history, r.root, intent.paths)
        if (review) return '该范围已有待复验的派发任务 ' + review.id + '。先核对报告，复验或退回。'
        // Native children keep the host's permissions. Only a coordinator needs assess.
        if (child) return
        return coordinate({ ...r, host: h }, intent)
      })
      if (reason) return deny(h, reason)
    }
  }
  return legacy ? hook(r, settings(), i) : {}
}
