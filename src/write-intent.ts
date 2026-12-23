import * as path from 'node:path'
import { file, hash, json, type Repo } from './workspace.js'
import type { Host } from './host-context.js'

const first = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && !!v.trim())

export function sessionKey(r: Repo, host: Host, e: any) {
  const id = first(e.conversationId, e.session_id, e.sessionId, e.sessionID, e.conversation_id)
  return hash(json([r.root, host, id])).slice(0, 24)
}

// Extract destinations only from recognizable shell writes. Unrelated reads,
// validation commands and workflow commands must not consume a decision.
const shellTargets = [
  /(?:^|[ \t;|&])(?:set-content|add-content|out-file|remove-item|tee(?:-object)?|touch|rm|del)\s+(?:-[a-z-]+\s+)*/gi,
  /(?:^|[^>&=\-])>>?(?![>&])\s*/g,
  /(?:^|[\s;|&])(?:cp|copy|copy-item)\s+(?:-[a-z-]+\s+)*(?:"[^"]+"|'[^']+'|[^\s;|]+)\s+(?:-Destination\s+)?/gi,
  /(?:^|[\s;|&])sed\s+-i\S*\s+(?:"[^"]+"|'[^']+'|[^\s;|]+)\s+/gi,
  /\b(?:writeFileSync|writeFile|appendFileSync|WriteAllText|WriteAllLines|AppendAllText|unlinkSync)\s*\(\s*/gi,
  /\b(?:Path|open)\(\s*(?=['"][^'"]+['"]\s*(?:\)\.write_(?:text|bytes)|,\s*['"][wax]))/g,
]
function destinations(line: string) {
  const result: string[] = []
  // Don't treat quoted examples in searches or logs as writes.
  const quoted = [...line.matchAll(/"[^"\r\n]*"|'[^'\r\n]*'/g)]
  for (const pattern of shellTargets) {
    for (const m of line.matchAll(pattern)) {
      const start = m.index! + m[0].search(/\S/)
      if (
        quoted.some((q) => start > q.index! && start < q.index! + q[0].length) &&
        !/^\s*(?:node|python\d*|pwsh|powershell|bash|sh)(?:\.exe)?\s/i.test(line)
      )
        continue
      const rest = line.slice(m.index! + m[0].length)
      const name = rest.match(/^(?:"([^"]+)"|'([^']+)'|([^\s;|,)&]+))/)
      const dest = name && first(...name.slice(1))
      if (dest && !/^(?:nul|\$null|\/dev\/null)$/i.test(dest)) result.push(dest)
    }
  }
  return result
}
export function toolName(event: any) {
  return event.tool_name ?? event.toolName ?? event.toolCall?.name ?? event.tool
}
export function toolArguments(event: any) {
  const raw =
    event.tool_input ?? event.toolCall?.args ?? event.toolArgs ?? event.toolInput ?? event.args ?? {}
  let args = raw
  if (typeof raw === 'string') {
    try {
      args = JSON.parse(raw)
    } catch {
      args = { command: raw }
    }
  }
  return args ?? {}
}
export function shellCommand(args: any) {
  return first(args.command, args.CommandLine, args.cmd, args.command_line) ?? ''
}
export function writeIntent(r: Repo, host: Host, event: any, shell = false) {
  const args = toolArguments(event)
  const command = shellCommand(args)
  const patch = first(args.patch, args.patchText, args.patch_text, args.input, command)
  const names = patch?.includes('*** Begin Patch')
    ? Array.from(patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm), (m) =>
        m[1].trim(),
      )
    : shell
      ? destinations(command)
      : [
          first(
            args.file_path,
            args.filePath,
            args.path,
            args.Path,
            args.TargetFile,
            args.target_file,
            args.filename,
            args.file,
            args.notebook_path,
            args.absolute_path,
            args.targetFile,
            args.target,
          ),
        ].filter((v): v is string => !!v)
  const paths = new Set<string>()
  const cwd = path.resolve(r.root, event.cwd || '.')
  let outside = false
  for (const name of names) {
    const rel = path.relative(r.root, path.resolve(cwd, name))
    if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
      outside = true
      continue
    }
    file(r.root, rel)
    paths.add(rel.split(path.sep).join('/'))
  }
  const turn = first(event.turn_id, event.turnId, event.lastUserInput)
  return {
    key: sessionKey(r, host, event),
    turn: turn ? hash(turn) : undefined,
    external: outside && !paths.size,
    mixed: outside && !!paths.size,
    paths: [...paths],
    skip: shell && !names.length,
  }
}
export type WriteIntent = ReturnType<typeof writeIntent>
