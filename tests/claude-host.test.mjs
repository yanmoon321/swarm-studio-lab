import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { insideClaude, parallel, sandbox, task, taskBook } from './helpers.mjs'

async function project(t, host = 'claude') {
  const box = await sandbox(t)
  const init = await box.cli(['init', '--host', host])
  assert.equal(init.code, 0, init.all)
  box.write(task, taskBook)
  return box
}

describe('Claude Code 会话内不再启动 claude CLI', parallel, () => {
  for (const args of [
    ['delegate', '梳理启动流程', '--host', 'claude'],
    ['delegate', '修改 a.txt', '--write', '--host', 'claude'],
    ['delegate', '梳理启动流程'],
    ['delegate', '梳理启动流程', '--platform', 'claude', '--host', 'claude'],
    ['swarm', '梳理启动流程', '--worker', 'reader=阅读', '--host', 'claude'],
    ['run', 'research', task, '--host', 'claude', '--wait'],
    ['run', 'build', task, '--host', 'claude', '--wait'],
  ])
    test(args.join(' '), async (t) => {
      const box = await project(t)
      const result = await box.cli(args, insideClaude)
      assert.equal(box.claudeStarted(), false, '启动了 claude CLI')
      assert.equal(result.code, 1, result.all)
      assert.match(result.err, /原生 Agent 工具/)
      assert.equal(box.daemonStarted(), false, '拒绝前不应启动 daemon')
      assert.equal(box.state('swarm'), false, '拒绝前不应留下运行目录')
      assert.equal(box.state('jobs'), false, '拒绝前不应留下派发记录')
    })
})

describe('不是 Claude 再开 Claude 时照常派发', parallel, () => {
  for (const [name, host, env] of [
    ['Codex 主会话', 'codex', {}],
    ['Claude Code 里另开的 Codex 主会话', 'codex', insideClaude],
    ['没有原生子代理的普通终端', 'claude', {}],
  ])
    test(name, async (t) => {
      const box = await project(t, host)
      const result = await box.cli(['run', 'research', task, '--host', host, '--platform', 'claude', '--wait'], env)
      assert.equal(result.code, 0, result.all)
      assert.equal(box.claudeStarted(), true)
    })
})

describe('Claude 主会话的指引', parallel, () => {
  const hook = async (box, event) => {
    const result = await box.cli(['hook', '--host', 'claude'], insideClaude,
      JSON.stringify({ session_id: 's1', cwd: box.project, ...event }))
    assert.equal(result.code, 0, result.all)
    return JSON.parse(result.out)
  }

  test('会话开场要求使用原生子代理', async (t) => {
    const out = await hook(await project(t), { hook_event_name: 'SessionStart' })
    const text = out.hookSpecificOutput.additionalContext
    assert.match(text, /原生 Agent 工具/)
    assert.match(text, /禁止再启动 claude CLI/)
    assert.doesNotMatch(text, /不要重复启动原生子代理/)
    assert.doesNotMatch(text, /可用外部 CLI claude/)
  })

  test('写入前的规模提示不引向自己的 CLI', async (t) => {
    const box = await project(t)
    const out = await hook(box, { hook_event_name: 'PreToolUse', tool_name: 'Write',
      tool_input: { file_path: box.project + '/a.txt', content: 'y' } })
    assert.equal(out.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(out.hookSpecificOutput.permissionDecisionReason, /原生 Agent 工具/)
    assert.doesNotMatch(out.hookSpecificOutput.permissionDecisionReason, /delegate/)
  })

  test('实现、调研和验收子代理都能通过派发检查', async (t) => {
    const box = await project(t)
    for (const tool_input of [
      { subagent_type: 'general-purpose', prompt: '任务书：' + task },
      { subagent_type: 'Explore', prompt: '梳理启动流程' },
      { subagent_type: 'Explore', prompt: '角色：review\n任务书：' + task },
    ])
      assert.deepEqual(await hook(box, { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input }), {}, tool_input.prompt)
  })

  test('Codex 主会话仍优先使用 Swarm', async (t) => {
    const { out, code, all } = await (await project(t, 'codex')).cli(['ensure', '--host', 'codex'])
    assert.equal(code, 0, all)
    assert.doesNotMatch(out, /原生 Agent 工具/)
  })

  test('更新会替换旧版自动生成的 AGENTS.md，保留用户改过的内容', async (t) => {
    const box = await project(t)
    const current = box.read('AGENTS.md')
    const old = current.split('\n').filter(line => !line.startsWith('Claude Code 主会话例外')).join('\n')
    assert.notEqual(old, current)
    box.write('AGENTS.md', old)
    assert.equal((await box.cli(['update'])).code, 0)
    assert.equal(box.read('AGENTS.md'), current)
    const edited = old.replace('Comet 遵循官方技能', 'Comet 由我处理')
    box.write('AGENTS.md', edited)
    assert.equal((await box.cli(['update'])).code, 0)
    assert.equal(box.read('AGENTS.md'), edited)
  })
})
