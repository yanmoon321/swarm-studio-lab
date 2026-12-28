import fs from 'node:fs'
import { hash, text, save } from './workspace.js'
import type { Plan } from './hosts.js'

const begin = '<!-- agent-workflow:start -->',
  end = '<!-- agent-workflow:end -->'
export const cometRule =
  '只在用户指定 Comet 或续接该变更时走官方流程。Shape 确认后，普通 Native Build 需要子代理时由主会话直接执行 agent-workflow delegate --write --comet <变更名> --session <真实会话标识> --host <当前平台>，需独立验收加 --review independent。自动领取和回报后按返回的 Verify 任务复核全部验收项，复用匹配的证据，只补缺口。Swarm 完成不代表正式通过。用户确认、归档与 Git 交付遵循官方规则。Supervisor 接管的任务不重复派发。'
const block = [
  begin,
  '主会话按需读 .agents/skills/ 下的技能，Claude 用 .claude/skills/。agent-workflow 管分工、复验与收尾。提炼可复用经验用 reflect，同类错误复发用 correct，审查 AI 指令用 no-prose。Comet 遵循官方技能。',
  '各平台的主会话自行判断是否需要子代理。需要时优先执行 agent-workflow delegate "完整目标、授权边界和验收要求" --host <主会话所在平台> 启动 Swarm，已授权开发加 --write，只读不加。遵循角色和 swarmPlatforms 配置，用户临时指定混合平台时重复传 --platform 平台名。同一目标委派一次，等待验收并核对证据。无需用户准备任务书或调用命令。无需委派时直接处理。执行者只处理自己的分工，禁止递归派发。Swarm 成员按本轮说明使用消息工具或回执 to 协作。',
  'Claude Code 主会话例外。由 Claude 承担的分工（含 Comet Build）直接用原生 Agent 工具派子代理，禁止再启动 claude CLI，仅对其他平台使用 delegate。',
  cometRule,
  end,
].join('\n')

// The prefetcher accepts only the current standalone file, not an older
// block or an installation surrounded by project-specific instructions.
export const generatedGuide = block + '\n'

// SHA-256 of complete, LF-normalized blocks emitted by earlier releases.
// Freeze legacy output independently of the current session rule. Never replace a user's edited block.
const generated = new Set([
  hash(block),
  '97ec1c8f7c8e2ced7aee475a8e20378dac45331bae3d6d1ff10e936e06dffc0e', // before native Claude subagents
  '9678333881dd4386a14916006a5930b56bb8431c51338031e873d32eb8bed220', // Studio before Native Build integration
  '56584ccfddcab777322e5d7261897128a921102cda16da82b75e4e7e982c64a6', // host-neutral briefing
  'e8e599c332082f56b085fb401abd27674016ed574ed78a54103ea1d88158ef5c', // initial Swarm briefing
  '21cb2273d0d7c3698669b68408106f226e38087e371df05a4e1487fe4ca6a5bf', // 2.4.7
  '7563b022727bacd6b1e3bbd909ab3b87953949ac6eb88930472eb83ad4fc048f', // 2.4.6
  '04514a9e21afa8569f4fd6370959b15e16d155e6c382d3a3d4ff0c201d896f3f', // 2.4.4 catalog
  'd5a85be50653058a43c20e4d007f2a2928a091ab25356e27ad0ae3f395a436b0',
  'ef70f03e15a8c3c7b0ec1ea62c9b6af446ad6da006aa363e3b785c8654a72dc4',
  '29f3879a05c725e7afca7dcb982f8c1b0a2cd1112b834ce6c34e8217e29f22d0', // 2.4.4 native
  '49a980814d3ca47bcb374b4c4ba50c9f09ca410c582b0762df358f76cd322269', // 2.4.4
  'f262faeac7393870c46c7701f09cab99a0e66decce120b5d2749fe175076adcd', // 2.4.3
  'b528c1bd06494c4eaf745bd623415878363c9bddd37d7aa9390f2f49f811e6f1', // coordinator
  'f3126c7be0ef8800af714d28ea49c03f29e1e912c49b58d29c1cdf1ff614d507', // dispatch
  'efe5eab308a79d73c1a17a5f4b5535e4aa71af5ed4b9f802dcb12b69fb7334af', // CLI
  'fe8ac07c5bc91bfdb0a85f2d40cdb64f5e7a094a1108ac96b9353c176cbe68b0', // original
  '63d90f630309ddb450f6cc5510bb303802af847c1f2027f9a974f7a4f2e1df10', // original status
  '0306352d5d384cc136fdd38088f2fee12594f1b9cf4d64a5607318887ea3420f', // CLI status
  '8617e76e9629dbe64b2f045b92fad8906f7724458e67cabf83079f3791bd8b10', // dispatch status
  '536c17b3f46745d4229f8a70a8724dd1711e30f9ea4081d0c92fbdcb5a67aae3', // native status
  '5492c80478679f46669197ac7a776e6c1bc1ed42a7f826053fb7352e66078282', // transition
  'eb86af452ccf77979b142d113e5ccd5c18edec070b4a0be46f8653d9e42618f0', // transition status
])
function managedBlock(source: string) {
  const start = source.indexOf(begin)
  const stop = source.indexOf(end)
  if (start < 0 || stop < start || source.lastIndexOf(begin) !== start || source.lastIndexOf(end) !== stop)
    return
  const candidate = source.slice(start, stop + end.length)
  return generated.has(hash(candidate.replace(/\r\n/g, '\n'))) ? candidate : undefined
}

export function prepareInstructions(agents: string, plan: Plan, remove: boolean) {
  const previous = fs.existsSync(agents) ? text(agents) : ''
  if (!remove && previous.includes(begin) && !previous.includes(end))
    throw Error('请先检查 AGENTS.md 中未闭合的标记')
  if (!remove && !previous.includes(begin)) plan.createdAgents = !fs.existsSync(agents)
  return () => {
    const exact = plan.agents ? managedBlock(previous) : undefined
    if (remove) {
      if (exact) {
        const pos = previous.indexOf(exact)
        const rest = previous.slice(0, pos).replace(/\r?\n\r?\n$/, '') + previous.slice(pos + exact.length)
        if (!rest.trim() && plan.createdAgents) fs.unlinkSync(agents)
        else if (rest !== previous && !rest.includes(begin)) save(agents, rest)
      }
    } else if (exact && exact.replace(/\r\n/g, '\n') !== block) {
      save(agents, previous.replace(exact, exact.includes('\r\n') ? block.replace(/\n/g, '\r\n') : block))
    } else if (!previous.includes(begin)) {
      save(agents, previous + (previous ? '\n\n' : '') + block + (previous ? '' : '\n'))
      plan.agents = true
    }
  }
}
