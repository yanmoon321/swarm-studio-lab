// Project plugin for the OpenCode server API.
import { Plugin } from '@opencode/plugin'
import { spawnSync } from 'node:child_process'

export default Plugin.define({
  id: 'agent-workflow',
  async setup(ctx) {
    const cwd = ctx.location.directory
    const invoke = (data) => {
      const flags = ['hook', '--host', 'opencode']
      const win = process.platform === 'win32'
      const p = spawnSync(
        win ? 'cmd.exe' : 'agent-workflow',
        win ? ['/d', '/c', 'agent-workflow', ...flags] : flags,
        {
          input: JSON.stringify({ cwd, ...data }),
          cwd,
          windowsHide: true,
          timeout: 10000,
          encoding: 'utf8',
        },
      )
      if (p.status === 0) {
        try {
          const result = JSON.parse(p.stdout)
          if (result && typeof result === 'object' && !Array.isArray(result)) return result
        } catch {
          // Do not copy hook output or user tool arguments into session errors.
        }
      }
      const message = 'agent-workflow 钩子没有返回有效结果，请检查命令路径、项目配置和任务记录。'
      if (data.hook_event_name === 'SessionStart') return { context: message, retry: true }
      throw new Error(message)
    }
    const contexts = new Map()
    await ctx.session.hook('context', (event) => {
      const key = event.sessionID
      if (!key || !contexts.has(key)) {
        const { context, retry } = invoke({ hook_event_name: 'SessionStart', session_id: key })
        if (retry) {
          event.system.push({ type: 'text', text: context })
          return
        }
        if (contexts.size >= 64) contexts.delete(contexts.keys().next().value)
        contexts.set(key, context)
      }
      const text = contexts.get(key)
      if (text) event.system.push({ type: 'text', text })
    })
    await ctx.tool.hook('execute.before', (event) => {
      if (!['write', 'edit', 'multiedit', 'apply_patch', 'patch', 'bash', 'shell'].includes(event.tool)) return
      const { deny } = invoke({
        hook_event_name: 'PreToolUse',
        tool_name: event.tool,
        tool_input: event.args ?? event.input,
        session_id: event.sessionID,
      })
      if (deny) throw new Error(deny)
    })
  },
})
