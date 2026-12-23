export const platformId = (id: string) => (id === 'gpt' ? 'codex' : id)

// Host = the application driving this session. Never infer it from the list of workers.
export const files = {
  codex: '.codex/hooks.json',
  claude: '.claude/settings.json',
  agy: '.agents/hooks.json',
  gemini: '.gemini/settings.json',
  copilot: '.github/hooks/agent-workflow.json',
  cursor: '.cursor/hooks.json',
  kiro: '.kiro/hooks/agent-workflow.json',
  qwen: '.qwen/settings.json',
  opencode: '.opencode/plugins/agent-workflow.js',
}
export type Host = keyof typeof files
export const hosts = Object.keys(files) as Host[]
export function hostArg(args: string[], detect = true): Host | undefined {
  const i = args.indexOf('--host')
  const raw = i < 0 ? (detect ? process.env.AGENT_WORKFLOW_HOST : undefined) : args.splice(i, 2)[1]
  if (i >= 0 || raw) {
    const id = raw === 'antigravity' ? 'agy' : platformId(raw ?? '')
    if (!id || !Object.hasOwn(files, id)) throw Error('支持的主会话 ' + hosts.join(', '))
    return id as Host
  }
  if (!detect) return
  const env = process.env
  const markers = {
    codex: env.CODEX_THREAD_ID || env.CODEX_SESSION_ID,
    claude: env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID,
    agy: env.AGY_SESSION_ID || env.ANTIGRAVITY_SESSION_ID,
    gemini: env.GEMINI_CLI || env.GEMINI_SESSION_ID,
    copilot: env.COPILOT_SESSION_ID,
    cursor: env.CURSOR_AGENT || env.CURSOR_TRACE_ID,
    kiro: env.KIRO_SESSION_ID,
    qwen: env.QWEN_CODE_SESSION_ID,
    opencode: env.OPENCODE_SESSION_ID || env.OPENCODE,
  }
  const matches = hosts.filter((h) => markers[h])
  return matches.length === 1 ? matches[0] : undefined
}
