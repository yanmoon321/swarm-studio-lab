import fs from 'node:fs'
import path from 'node:path'
import type { prepareProbe } from './swarm-probe.js'
import type { reviewGate, candidateGate } from './swarm-gate.js'
import { file } from './workspace.js'
import type { WorkKind } from '../web/protocol.js'

export type Work = { kind: WorkKind; detail: string; file?: string }
type Emit = (event: Work) => void

// Never publish provider output, tool arguments or reasoning. The two kinds of
// free text allowed on the board are explicit messages and scoped file edits.
const credential =
  /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie|private[_-]?key|密码|密钥|凭据)(?:\s*["'])?\s*[:=：]|(?:bearer\s+|sk-|gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w.-]{10,}|:\/\/[^/\s]+:[^/\s]+@|https?:\/\/127\.0\.0\.1:\d+\/(?:(?:candidate|proof)\/)?[\da-f-]{36}|(?:^|[^\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/i

// A slash-separated list of field names, a source path and a camelCase
// identifier can all exceed 64 bytes. Preserve recognizable names, not
// arbitrary encoded payloads. Check explicit credential markers first.
function sensitive(text: string) {
  if (credential.test(text)) return true
  for (const match of text.matchAll(/[\w+/-]{62,}={0,2}/g)) {
    const value = match[0]
    if (value.length < 64) continue
    if (/^[a-f0-9]+$/i.test(value)) {
      // A bare hex string could itself be a key. Only a labeled digest of
      // the right size is unambiguous enough for a report.
      const label = text.slice(Math.max(0, match.index - 40), match.index)
      const bits = /\bsha[-_]?(256|384|512)["']?\s*[:=：]?\s*["']?$/i.exec(label)?.[1]
      if (bits && Number(bits) === value.length * 4) continue
      return true
    }
    // Only allow a sequence of identifier words. Opaque runs, case noise,
    // padding, encoded bytes and long numeric fields stay private.
    const words = value.split(/[-_/]+|(?<=[a-z])(?=[A-Z])/)
    if (words.length < 2 || words.length * 3 > value.length ||
        words.some(word => word.length > 48 ||
          !/^(?:[a-z]+|[A-Z][a-z]+|[A-Z]+)?[0-9]{0,4}$/.test(word))) return true
  }
  return false
}
const pem = /-----BEGIN [^\r\n]*PRIVATE KEY-----/i
const withheld = '[已隐藏敏感内容]'
export function safeMessage(text: string) {
  if (pem.test(text)) return withheld
  return text
    .split(/\r?\n/)
    .map((line) => (sensitive(line) ? withheld : line))
    .join('\n')
}

// Peel a known shell launcher only at the start. In particular, "echo ... -c"
// and a successful final command in a pipeline are not verification evidence.
function invocation(raw: string) {
  const command = raw.trim()
  if (command.length > 65536) return ''
  const shell = command.match(
    /^(?:"(?:[A-Za-z]:[\\/][\w .\\/-]+[\\/])?(?:powershell|pwsh|cmd)(?:\.exe)?"|(?:[A-Za-z]:[\\/][\w.\\/-]+[\\/])?(?:powershell|pwsh|cmd)(?:\.exe)?|(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh)\s+(?:(?:-NoProfile|-NonInteractive|-NoLogo|\/d|\/s)\s+)*(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i,
  )
  if (!shell) return command
  const prefix = shell[0].slice(0, -shell[1].length)
  let body = shell[1].trim()
  const quoted = /^(['"])[\s\S]*\1$/.test(body)
  // In "sh -c node check.cjs" only node is the command; the file becomes $0.
  const posix = /(?:^|\/)(?:ba|z)?sh\s/.test(prefix)
  if (!quoted && posix) return ''
  if (quoted) body = body.slice(1, -1).trim()
  if (posix && shell[1].startsWith("'")) {
    // Shell-escaped single quotes in an otherwise single-quoted -c argument.
    if (body.replaceAll("'\\''", '').replaceAll("'\"'\"'", '').includes("'")) return ''
    body = body.replaceAll("'\\''", "'").replaceAll("'\"'\"'", "'")
  }
  if (/(?:powershell|pwsh)(?:\.exe)?"?\s/i.test(prefix)) {
    // Only discard fixed, non-branching PowerShell setup statements.
    body = body.replace(
      /^(?:(?:\[Console\]::OutputEncoding\s*=\s*\[(?:System\.)?Text\.Encoding\]::UTF8|\$ErrorActionPreference\s*=\s*['"]Stop['"])\s*;\s*)+/i,
      '',
    )
    body = body.replace(/^&\s+/, '')
  }
  return body
}

// A finite vocabulary keeps arguments, environment values and local paths out
// of the evidence channel. This is recognition only, never a command runner.
export function checkName(command: string): string | undefined {
  if (!command || command.length > 160 || /[\r\n]/.test(command)) return
  const words = command
    .trim()
    .split(/[ \t]+/)
    .map((word) => word.replace(/^(['"])([^'"]+)\1$/, '$2'))
  const executable = words[0].replace(/\.(?:exe|cmd)$/i, '')
  if (executable === 'node' && words.length === 2) {
    const script = words[1].replace(/^\.[\\/]/, '')
    if (/^(?:check|test|verify)\.[cm]?js$/.test(script)) return 'node ' + script
  }
  const label = [executable, ...words.slice(1)].join(' ')
  if (/^(?:npm test|npm run (?:test|check|lint|build)|(?:pnpm|yarn|bun) (?:run )?(?:test|check|lint|build))$/.test(label))
    return label
  if (/^(?:node --test|cargo (?:test|check|clippy)|go test \.\/\.\.\.|(?:python3? -m )?pytest|python3 -m unittest|vitest run|(?:npx )?tsc --noEmit)$/.test(label))
    return label
  return undefined
}

function classify(command: string): Work {
  // All display names below are fixed labels, never shell fragments.
  for (const [pattern, detail] of [
    [/^(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test\b/i, 'JS 测试'],
    [/^node(?:\.exe)?\s+--test\b/i, 'node --test'],
    [/^cargo\s+test\b/i, 'cargo test'],
    [/^go\s+test\b/i, 'go test'],
    [/^(?:python3?\s+-m\s+)?pytest\b/i, 'pytest'],
    [/^(?:npx\s+)?(?:vitest|jest|playwright\s+test)\b/i, '前端测试'],
    [
      /^(?:cargo\s+(?:check|clippy)|(?:npx\s+)?(?:tsc|eslint)\b|(?:npm|pnpm|yarn)\s+run\s+(?:check|lint))\b/i,
      '静态检查',
    ],
  ] as const) {
    if (pattern.test(command)) return { kind: 'test', detail }
  }
  if (
    /^(?:rg|cat|ls|grep|head|tail|find|sed\s+-n|Get-Content|Get-ChildItem|Select-String|git\s+(?:show|diff|log|status))\b/i.test(
      command,
    )
  )
    return { kind: 'read', detail: '查阅项目' }
  if (/^(?:apply_patch|Set-Content|Add-Content|Out-File|New-Item)\b/i.test(command))
    return { kind: 'write', detail: '修改文件' }
  if (/^node(?:\.exe)?\s+(?:-e|--eval)\s/.test(command))
    return { kind: 'run', detail: 'Node 内联脚本' }
  return { kind: 'run', detail: '执行命令' }
}

// Codex exec --json is a JSONL stream independent of the -o final receipt.
// A noisy command must not accumulate unlimited memory or break the turn.
export function codexStream(
  emit: Emit,
  onCheck?: (command: string, ok: boolean) => void,
  boundary?: Pick<ReturnType<typeof prepareProbe>, 'matches' | 'completed'>,
  diagnostic?: () => string,
  observe?: (entry: unknown) => void,
  gate?: Pick<ReturnType<typeof reviewGate>, 'allow' | 'lost'> & Partial<Pick<ReturnType<typeof candidateGate>, 'candidate' | 'assertion'>>,
  checks?: { matches(cmd: string): boolean; completed(ok: boolean, output: unknown): boolean },
) {
  let line = ''
  let skip = false
  function parse() {
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      if (gate && line.trim()) gate.lost()
      return
    }
    observe?.(entry)
    if (entry?.type === 'turn.failed') return emit({ kind: 'error', detail: '执行失败' })
    const start = entry?.type === 'item.started'
    const item = entry?.item
    if (!item || (!start && entry.type !== 'item.completed')) return
    if (item.type === 'mcp_tool_call' && item.server === 'aw_swarm' && item.tool === 'swarm_candidate')
      return gate?.candidate?.(start, item.id, item.status, item.result)
    if (item.type === 'mcp_tool_call' && item.server === 'aw_swarm' && item.tool === 'swarm_assert')
      return gate?.assertion?.(start, item.id, item.status, item.result)
    if (item.type === 'command_execution') {
      if (typeof item.command !== 'string') return gate?.lost()
      const command = invocation(item.command)
      const code = item.exit_code
      const ok = code === 0 && (item.status === undefined || item.status === 'completed')
      if (gate && !gate.allow(start, item.id, command, ok, item.aggregated_output)) return
      if (checks?.matches(command)) {
        if (start) return emit({kind:'test', detail:'本轮必验命令'})
        if (!checks.completed(ok, item.aggregated_output)) emit({kind:'error', detail:'必验命令未取得通过凭据'})
        return
      }
      const check = checkName(command)
      const probe = boundary?.matches(command)
      const label = probe ? (/\s['"]?--replay['"]?$/.test(command) ? '失败用例复验' : 'Node 独立断言') : check
      const action: Work = label ? { kind: 'test', detail: label } : classify(command)
      if (start) return emit(action)
      if (check) onCheck?.(check, ok)
      if (probe && !boundary!.completed(ok, item.aggregated_output, command))
        return emit({ kind: 'error', detail: diagnostic?.() || '独立断言未取得通过凭据' })
      if (
        Number.isSafeInteger(code) &&
        (action.kind === 'test' || action.kind === 'run' || code !== 0)
      ) {
        emit({ kind: ok ? 'result' : 'error', detail: action.detail + ' · 退出码 ' + code })
      } else if (!Number.isSafeInteger(code) && (label || item.status === 'failed')) {
        emit({ kind: 'error', detail: action.detail + '失败' })
      }
    } else if (item.type === 'file_change') {
      if (start) emit({ kind: 'write', detail: '应用文件修改' })
      else if (item.status === 'failed') emit({ kind: 'error', detail: '修改文件失败' })
      else if (item.status === 'completed') emit({ kind: 'write', detail: '已应用修改' })
    } else if (item.type === 'mcp_tool_call' && item.server !== 'aw_swarm') {
      if (!start && (item.status === 'failed' || item.result?.isError === true || item.result?.is_error === true))
        emit({ kind: 'error', detail: '工具调用失败' })
      if (!start) return
      // A shell bridge can run processes and write files. Never infer a read
      // from its server name or treat an MCP success as a check receipt.
      if (/^(?:read_file|search_graph|get_code_snippet|list_directory)$/.test(item.tool))
        emit({ kind: 'read', detail: '查询资料' })
      else emit({ kind: 'run', detail: '调用工具' })
    } else if (start && item.type === 'web_search') emit({ kind: 'read', detail: '检索网页' })
  }
  return (chunk: string) => {
    for (let i = 0; i < chunk.length;) {
      const end = chunk.indexOf('\n', i)
      const part = chunk.slice(i, end === -1 ? undefined : end)
      if (!skip && line.length + part.length > 512 * 1024) {
        // If both events exceed the telemetry ceiling there is no orphaned
        // id to expose the gap. A previous success must not mask it.
        gate?.lost()
        skip = true
      }
      if (!skip) line += part
      if (end === -1) break
      if (!skip) parse()
      line = ''
      skip = false
      i = end + 1
    }
  }
}

const protectedPath =
  /(?:^|\/)(?:\.env(?:\.|$)|\.git(?:\/|$)|\.ssh\/|\.npmrc|\.netrc|\.aws\/|\.agent-workflow\/|id_rsa|id_ed25519)|(?:\.pem|\.pfx|\.key|\.p12|\.jks|\.kdbx)$|credential|password|secret|token|auth\.json/i
function read(root: string, rel: string, maxBytes = 96 * 1024) {
  try {
    const src = file(root, rel)
    const stat = fs.lstatSync(src, { throwIfNoEntry: false })
    if (!stat) return null
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return
    const data = fs.readFileSync(src, 'utf8')
    if (/[\0\u001b\ufffd]/.test(data) || pem.test(data) || sensitive(data)) return
    return data
  } catch {
    // Telemetry must never compromise a delivery when the file is unavailable.
    return
  }
}

// Zero-context unified diff. Trim common edges then limit the in-memory
// longest-common-subsequence table. Avoid git hooks and plaintext temp files.
function diff(rel: string, before: string | null, after: string | null) {
  const lines = (s: string | null) => (s ? s.split(/(?<=\n)/) : [])
  const a = lines(before),
    b = lines(after)
  let at = 0,
    n = a.length,
    m = b.length
  while (at < n && at < m && a[at] === b[at]) at++
  while (n > at && m > at && a[n - 1] === b[m - 1]) {
    n--
    m--
  }
  const width = m - at + 1
  if (width * (n - at + 1) > 1_000_000) return
  const table = new Uint16Array(width * (n - at + 1))
  const index = (i: number, j: number) => (i - at) * width + j - at
  const score = (i: number, j: number) => table[index(i, j)]
  for (let i = n - 1; i >= at; i--) {
    for (let j = m - 1; j >= at; j--)
      table[index(i, j)] =
        a[i] === b[j] ? 1 + score(i + 1, j + 1) : Math.max(score(i + 1, j), score(i, j + 1))
  }
  const show = (s: string) => (s.endsWith('\n') ? s : s + '\n\\ No newline at end of file\n')
  let patch =
    '--- ' +
    (before === null ? '/dev/null' : 'a/' + rel) +
    '\n+++ ' +
    (after === null ? '/dev/null' : 'b/' + rel) +
    '\n'
  let i = at,
    j = at
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      i++
      j++
      continue
    }
    const x = i,
      y = j
    let chunk = ''
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) break
      if (j === m || (i < n && score(i + 1, j) >= score(i, j + 1))) chunk += '-' + show(a[i++])
      else chunk += '+' + show(b[j++])
      if (chunk.length > 16384) return
    }
    patch +=
      '@@ -' +
      (x + Number(i > x)) +
      ',' +
      (i - x) +
      ' +' +
      (y + Number(j > y)) +
      ',' +
      (j - y) +
      ' @@\n' +
      chunk
    if (patch.length > 16384) return
  }
  return Buffer.byteLength(patch) <= 16384 ? patch : undefined
}

export function safeRelativePath(rel: string) {
  return (
    !!rel && !protectedPath.test(rel) && !sensitive(rel) &&
    !/[:\r\n\0\\]/.test(rel) && !rel.startsWith('/') &&
    !rel.split('/').includes('..') && path.posix.normalize(rel) === rel
  )
}

export function sourcePath(rel: string) {
  return safeRelativePath(rel) &&
    /^(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:[cm]?[jt]sx?|py|rs|go|swift|kt|java|cs|c|cc|cpp|h|hpp|rb|php|vue|svelte|css|html)$/iu.test(rel) &&
    !/(?:^|[./_-])(?:local|settings|config|credentials?|private|secrets?|env)(?:[./_-]|$)/i.test(rel)
}

// Keep the exact data used for diffing, confined to one opening prompt.
// Ineligible, partial or expensive views fall back to ordinary inspection.
export function sourceView(root: string, files: string[], limit: number,
  snapshots?: ReadonlyMap<string, string | null>, wide = false) {
  if (!files.length || files.length > 12) return
  const data: [string, string][] = []
  for (const name of files) {
    const rel = name.split(path.sep).join('/')
    if (!sourcePath(rel)) return
    const value = snapshots ? snapshots.get(rel) : read(root, rel, wide ? 512 * 1024 : undefined)
    if (typeof value !== 'string' || Buffer.byteLength(value) > limit ||
        (wide && Buffer.byteLength(value) > 512 * 1024) ||
        (snapshots && (/[\0\u001b\ufffd\p{Cs}]/u.test(value) || pem.test(value) || sensitive(value))) ||
        /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value)) return
    data.push([rel, value])
  }
  const json = JSON.stringify(data)
  return Buffer.byteLength(json) <= limit ? json : undefined
}

// Host-only snapshots for self-tests and comparison. Never send a wide
// bundle as a prompt or a tool response.
export function sourceBundle(root:string, files:string[], wide=false, snapshots?:ReadonlyMap<string,string>) {
  return sourceView(root,files,wide ? 2*1024*1024 : 256*1024,snapshots,wide)
}

export function trackFiles(root: string, files: string[], emit: Emit, wide = false, opening?:ReadonlyMap<string,string>) {
  const limit=wide ? 512*1024 : undefined
  const snapshots = new Map<string, string | null>()
  for (const name of files.slice(0, 32)) {
    const rel = name.split(path.sep).join('/')
    if (!safeRelativePath(rel)) continue
    const previous = opening ? opening.get(rel) : read(root, rel,limit)
    if (previous !== undefined) snapshots.set(rel, previous)
  }
  // A shell can update files without emitting a file_change event. Only
  // snapshot already eligible, bounded files on an explicit final-read path.
  // A mismatch may invalidate a receipt, never establish a successful read.
  let atRead = snapshots
  function checkpoint() {
    atRead = new Map()
    for (const file of snapshots.keys()) {
      const value = read(root, file,limit)
      if (value !== undefined) atRead.set(file, value)
    }
  }
  function finish() {
    let changedAfterRead = false
    for (const [file, previous] of snapshots) {
      const current = read(root, file,limit)
      // A previously observable file may have become too large or sensitive.
      // This invalidates the earlier view without disclosing any contents.
      if (current !== atRead.get(file)) changedAfterRead = true
      if (current === undefined || current === previous) continue
      const patch = diff(file, previous, current)
      if (patch) emit({ kind: 'diff', detail: patch, file })
      else emit({ kind: 'write', detail: '文件有变动，差异过大', file })
    }
    return changedAfterRead
  }
  return Object.assign(finish, { checkpoint, opening: () => sourceView(root, files, 2048, snapshots) })
}
