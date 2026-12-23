import fs from 'node:fs'
import path from 'node:path'
import { workerId, childSession } from './actor.js'
import { latest, handoffHint, handoffReminder } from './handoff.js'
import { approve, confirmation } from './approval.js'
import { body, template, validate, type Kind } from './docs.js'
import { hash, json, parse, save, type Repo } from './workspace.js'
import type { Config } from './schema.js'

type Pending = { dated?: boolean; kind: Kind; target: string; prior: string; turn?: string; attempts: number }
type Input = {
  hook_event_name: string
  session_id?: string
  turn_id?: string
  prompt?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  stop_hook_active?: boolean
  agent_id?: string
}
export function hook(r: Repo, c: Config, i: Input) {
  const worker = childSession(i) || !!workerId()
  const event = i.hook_event_name
  const context = (additionalContext: string) => ({
    hookSpecificOutput: { hookEventName: event, additionalContext },
  })
  if (event === 'UserPromptSubmit' && i.session_id && !worker && approve(r, i.session_id, i.prompt ?? ''))
    return context('用户已确认。仅重试刚才被拦截的同一操作一次。')
  if (event === 'PreToolUse') {
    const t = i.tool_input || {}
    const deny = (permissionDecisionReason: string) => ({
      hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason },
    })
    if (
      /^(send_input|SendMessage)$/.test(i.tool_name || '') &&
      c.guards.subagentContextTokens != null &&
      typeof t.context_tokens === 'number' &&
      t.context_tokens >= c.guards.subagentContextTokens &&
      !/续用[：:]\s*\S/.test(String(t.message ?? ''))
    )
      return deny('上下文达到上限，请另开子任务，或写明续用理由。')
    if (c.preferences.confirmTools.includes(i.tool_name || '')) {
      if (!i.session_id || worker) return deny('该操作需要主会话确认')
      const reason = confirmation(r, i.session_id, i.tool_name!, t)
      if (reason) return deny(reason)
    }
    return {}
  }
  if (event === 'SubagentStart')
    return context('遵守任务书范围，不递归派发或归档，不推送。完成后报告变更、验证结果和未验证项。')
  if (event === 'PreCompact' && c.preferences.handoffReminder && !worker) {
    save(handoffReminder(r), String(Date.now()))
    return { systemMessage: '即将压缩上下文。恢复后请核对后台状态并整理交接。' }
  }
  if (event === 'SessionStart') {
    if (worker) return context('只执行收到的任务书，不接手其他任务。')
    return context(
      '主会话偏好 ' +
        (c.preferences.coordinator || '沿用宿主') +
        '，内置子代理偏好 ' +
        (c.preferences.nativeModel || '沿用宿主') +
        '。' +
        '询问分工时查 agent-workflow config show --json，查询模型时按需加 --models。按项目 AGENTS.md 协作，接手时核对当前分支、agent-workflow status --pending。' +
        handoffHint(r, c) +
        '以本轮用户要求为准。',
    )
  }
  if (!i.session_id || worker) return {}
  const state = path.join(r.state, 'docs', hash(r.root + '\0' + i.session_id) + '.json')
  if (event === 'UserPromptSubmit') {
    const prompt = (i.prompt || '').trim()
    const reminder = handoffReminder(r)
    const remind = () =>
      c.preferences.handoffReminder && fs.existsSync(reminder)
        ? context(
            '已有交接提醒。先核对 status 和最近改动，再提醒用户用“写交接文档”完成交接，不要擅自写文件。',
          )
        : {}
    const old: Pending | undefined = fs.existsSync(state) ? parse(state) : undefined
    if (
      old &&
      old.attempts > 0 &&
      (prompt.startsWith('[agent-workflow]') || (i.turn_id && old.turn === i.turn_id))
    )
      return {}
    fs.rmSync(state, { force: true })
    if (
      /先不写|不要写|不用写|别写|不落盘|只回复|只看|怎么写|如何写|自定义格式|按我的格式|仅在聊天|别改|不要改(?:动)?(?:文档|文件)|不修改文件|不写入/.test(
        prompt,
      ) ||
      /只读/.test(prompt.replace(/只读代码/g, '')) ||
      /^(?:不要|不用|别|先不)(?:改|修改)(?!代码)/.test(prompt)
    )
      return {}
    const explicit = prompt.match(/^@workflow\s+(guide|handoff)(?:\s+([^\n]+))?$/i)
    if (
      !explicit &&
      !/^(?:请|帮我)?交接(?:一下|吧)?[。！]?$/.test(prompt) &&
      !/(写|整理|生成|补充|更新|创建|输出|做|留|准备|给).{0,32}(交接|说明文档|使用说明|操作指南)|(交接文档|说明文档).{0,8}(写|整理|更新|生成)/s.test(
        prompt,
      )
    )
      return remind()
    const kind: Kind = explicit
      ? (explicit[1].toLowerCase() as Kind)
      : /交接/.test(prompt)
        ? 'handoff'
        : 'guide'
    const destination = prompt.match(
      /(?:保存到|存到|放到|放在|写到|写入|输出到|另存为|目标文件[：:]?|更新|补充|创建)\s*[`"'“]?([\w./\-\u4e00-\u9fff]+\.md)\b/i,
    )?.[1]
    const names = prompt.match(/[\w./\-\u4e00-\u9fff]+\.md\b/gi) ?? []
    if (!explicit && !destination && names.length > 1)
      return context('有多个文档路径，请先确定输出位置，勿覆盖参考文件。')
    const target = (
      explicit?.[2] ||
      destination ||
      (!/参考|参照|根据|阅读|按照/.test(prompt) && names.length === 1 ? names[0] : c.documents[kind])
    ).trim()
    if (kind === 'handoff' && target === 'auto') {
      const last = latest(r, c)
      save(
        state,
        json({ kind, target: last, prior: hash(body(r, last)), dated: true, turn: i.turn_id, attempts: 0 }),
      )
      return context(
        '由主会话选择极短题名，执行 agent-workflow handoff "题名" 新建 HANDOFF 文档，按各节补全事实和提示词，再运行 agent-workflow validate handoff，把提示词原样附在回复中。\n' +
          template(r, kind),
      )
    }
    if (!target.endsWith('.md')) return {}
    const tpl = template(r, kind)
    save(state, json({ kind, target, prior: hash(body(r, target)), turn: i.turn_id, attempts: 0 }))
    return context(
      '本轮请更新 ' +
        target +
        '，保留无关内容。按下列二级标题逐节填入真实内容，不留模板占位符。用户明确指定其他格式时优先遵从用户。\n' +
        tpl,
    )
  }
  if (event !== 'Stop' || !fs.existsSync(state)) return {}
  const p: Pending = parse(state)
  if (i.turn_id && p.turn && p.turn !== i.turn_id && !i.stop_hook_active) return {}
  const target = p.dated ? latest(r, c) : p.target
  const missing = validate(r, p.kind, target)
  const unchanged = p.dated ? target === p.target : hash(body(r, target)) === p.prior
  if (!unchanged && !missing.length) {
    if (p.kind === 'handoff') fs.rmSync(handoffReminder(r), { force: true })
    fs.rmSync(state, { force: true })
    return {}
  }
  const reason =
    '[agent-workflow] ' +
    target +
    (unchanged ? ' 尚未更新。' : ' ') +
    (missing.length ? '请补齐：' + missing.join('、') : '请提供本轮真实进度。')
  if (i.stop_hook_active || p.attempts >= 1) {
    fs.rmSync(state, { force: true })
    return { systemMessage: reason + ' 请手动核对。' }
  }
  save(state, json({ ...p, attempts: 1 }))
  return { decision: 'block', reason }
}
