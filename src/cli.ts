#!/usr/bin/env node
import fs from 'node:fs'
import { repo } from './workspace.js'

const [action, ...args] = process.argv.slice(2)
async function main() {
  if (action === 'studio') return (await import('./studio.js')).studio()
  if (action === '--version' || action === '-v')
    return console.log(
      JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
    )
  if (!action || ['help', '-h', '--help'].includes(action)) {
    const { reviewSkills, templateNames } = await import('./docs.js')
    console.log(
      'comet-guide [主题] | memory / knowledge <官方子命令> | comet <官方命令及参数>\n' +
        'studio （启动实验面板）\n' +
        'delegate <目标> [--write] [--writers open|auto|1..6] [--scope 文件 ...] [--context-file 需求.md] [--reuse-session] [--metrics] [--repo-map] [--sandbox-checks [--node-deps] [--probe node|python] [--probe-entry 文件#导出[:tuple]] [--isolated-tools review|all] [--prefetch-references] [--dedupe-observations] [--draft-checks] [--prepared-review] [--typed-contracts]] [--comet 变更名 --session 真实会话 [--review independent|current-session]] [--host ID] [--platform [成员名=]平台 ...] [--model ID] [--effort 档位] （主会话自动委派）\n' +
        'swarm <目标> [--worker 名称=职责] [--platform [成员名=]平台 ...] [--model ID] [--effort 档位] [--build [成员名=]任务书 ...] | swarm board <ID>\n' +
        'agent-workflow init [--host ID] [--preset multi-role] [--config <YAML|JSON>] [--full] [--git-hooks] [--codex-hooks] [--comet [-- <comet init 参数>]] | update | uninstall | doctor | ensure [--host ID] [--json]\n' +
        'config show [--host ID] [--json] [--models [ID]] | set <键> <值> | unset <键> | role <名> <职责> [--readonly] | platform [名称] <JSON>\nhandoff [极短主题] | template ' +
        templateNames.join('|') +
        ' | worktree <新分支> <路径> [起点] | stats [--json] | status [--pending] [--host ID] [--recent N] [--json] (pending 含待复验与失败) | run <角色> <任务书> [其他独立任务书...] [--readonly] [--host ID] [--platform ID] [--model ID] [--for <实现编号>] [--wait] [--require-review] [--dry-run]\n' +
        'wait <ID> | done <ID> [证据] [--json] | reject/close <ID> <原因> | cancel <ID> --confirm | retry <ID>\nbacklog list/add/close | ' +
        reviewSkills.join(' | ') +
        ' (显示技能指引) | search 路径或关键词 [--comet [--path 相对路径] [--phase 阶段] [--operation 操作]] | history [主题] [--text] [--page N] | history add 模块主题 改动与原因 验证与缺口\nindex set 模块 [完整代码路径...] [--name 名称] [--entry 功能键[=显示名] 文件#符号] [--test 测试路径] [--ref 文档] [--drop 功能] | index retire 模块 | index sync | index affected | index connect-comet\nnotes [模块] | notes set 模块 键 经验或--drop [代码路径...] | validate guide|handoff [项目文档] | assess <会话编号> direct|extend <目标> <工作> <理由> <文件...> | check-task <任务书> | check-task --parallel --group 路径... --group 路径... | check <Git 钩子名>',
    )
    return
  }
  if (['comet', 'memory', 'knowledge', 'comet-guide', 'guide'].includes(action)) {
    if (action === 'comet' && process.env.AGENT_WORKFLOW_SWARM_MEMBER)
      throw Error('Swarm 成员只回传交付证据，Comet 由主会话推进')
    const { guide, official } = await import('./comet.js')
    if (action === 'comet-guide' || action === 'guide') return guide(args)
    return official(action === 'comet' ? args : [action, ...args])
  }
  if (['history', 'search', 'notes', 'index', 'recall', 'record'].includes(action)) {
    const { projectKnowledge } = await import('./knowledge.js')
    const { config } = await import('./config.js')
    const r = repo()
    return projectKnowledge(r, () => config(r), action, args)
  }
  const { hostCommand } = await import('./host-cli.js')
  return hostCommand(action, args)
}
main().catch((e) => {
  if (action === 'hook') {
    console.error('agent-workflow: ' + e.message)
    process.exitCode = 2
  } else {
    console.error(e.message)
    process.exitCode = 1
  }
})
