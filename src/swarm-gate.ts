import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { file, save } from './workspace.js'

// Avoid shell-specific expansion and quote rules. Unsupported paths keep
// ordinary independent verification with the full merged candidate.
export function canReadPacket(dir: string) {
  return /^[\p{L}\p{M}\p{N} _./:\\()-]+$/u.test(dir)
}

// Runs as a read-only Node command. No host handles, project imports, model
// polling, or context history. watch is a hint, including on Windows.
function waitForCandidate(target: string, ms: number) {
  const fs: typeof import('node:fs') = require('node:fs')
  let watch: import('node:fs').FSWatcher | undefined
  let done = false
  let busy = 0
  const timeout = setTimeout(() => finish(), ms)
  const poll = setInterval(read, 1000)
  function finish(packet?: Buffer) {
    if (done) return
    done = true
    clearTimeout(timeout)
    clearInterval(poll)
    watch?.close()
    if (packet) process.stdout.write(packet)
    else process.exitCode = 1
  }
  function read() {
    try { finish(fs.readFileSync(target)) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      if (!['EBUSY', 'EACCES', 'EPERM'].includes(code ?? '') || ++busy >= 5) finish()
    }
  }
  try {
    watch = fs.watch(require('node:path').dirname(target), read)
    watch.on('error', () => watch?.close())
  } catch { /* polling fallback */ }
  read()
}

export function reviewGate(dir: string, timeout: number, opened: () => void) {
  if (!canReadPacket(dir)) throw Error('不支持提前读取此路径')
  const script = file(dir, 'wait-' + randomUUID() + '.cjs')
  const target = script + '.ready'
  const name = script.replaceAll('\\', '/')
  const single = "'" + name.replaceAll("'", "''") + "'"
  const commands = new Set([single, '"' + name + '"', name].map(p => 'node ' + p))
  const reader = "'use strict'\n;(" + waitForCandidate.toString() + ')(...' + JSON.stringify([target, timeout * 1000]) + ')\n'
  save(script, reader)
  function intact() {
    try {
      const stat = fs.lstatSync(script)
      return stat.isFile() && stat.nlink === 1 && stat.size === Buffer.byteLength(reader) &&
        fs.readFileSync(script, 'utf8') === reader
    } catch { return false }
  }
  return {
    command: 'node ' + single,
    digest: createHash('sha256').update(reader).digest('hex'),
    ...receiptGate(opened, commands, intact, text => save(target, text + '\n'), () => {
      try { fs.rmSync(script, { force: true }) }
      finally { fs.rmSync(target, { force: true }) }
    }),
  }
}

// Only this capability is exposed to a preparing verifier. The MCP handler
// serves data only. Its I/O must finish before any evidence is admissible.
export function candidateGate(opened: () => void) {
  return receiptGate(opened, new Set(), () => true)
}

// A serial reviewer starts on an already merged tree. Its execution stream
// needs exactly the same completeness checks, including subsequent attempts.
export function serialGate() {
  return receiptGate(() => {}, new Set(), () => true, undefined, undefined, true)
}

function receiptGate(opened: () => void, commands: Set<string>, intact: () => boolean,
  publish?: (packet: string) => void, cleanup?: () => void, serial = false) {
  const waiting = new Set<() => void>()
  const requests = new Set<string>()
  const assertions = new Set<string>()
  const receipts = new Set<string>()
  let served = false
  // Mark each execution by its start, never by the moment its output arrived.
  // false = began before the merge, null = already completed. Neither can
  // be used as evidence for a new command, even if its text is identical.
  const ids = new Map<string, { command: string; wait: boolean } | false | null>()
  let packet: string | undefined
  let ready = serial
  let closed = false
  let invalid = false
  return {
    async read(signal: AbortSignal) {
      if (!closed && !signal.aborted && !packet) await new Promise<void>(resolve => {
        const wake = () => {
          waiting.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        waiting.add(wake)
        signal.addEventListener('abort', wake)
      })
      if (!packet || signal.aborted || closed) throw Error('本轮已结束或取消')
      served = true
      return packet
    },
    candidate(start: boolean, id: unknown, status: unknown,
      result?: {isError?: boolean; is_error?: boolean; content?: {type: string; text?: string}[]}) {
      if (closed || publish || typeof id !== 'string' || !id) return
      if (start) {
        if (requests.has(id) || ids.has(id)) invalid = true
        requests.add(id)
        ids.set(id, null)
        return
      }
      if (!requests.delete(id) || ready || !served || !packet || status !== 'completed' ||
          result?.isError || result?.is_error || result?.content?.length !== 1) return
      const part = result.content[0]
      if (part?.type === 'text' && part.text === packet) {
        ready = true
        opened()
      }
    },
    admitted: () => !closed && (serial || served),
    assertDelivered() {
      if (closed || invalid || !ready) throw Error('缺少本轮合并候选的完整接收凭据')
    },
    submitted(text: string) {
      if (closed || (!serial && !served)) throw Error('尚未接收合并候选')
      const receipt = text + '\nmeasured-' + randomUUID()
      receipts.add(receipt)
      return receipt
    },
    assertion(start: boolean, id: unknown, status: unknown,
      result?: {isError?: boolean; is_error?: boolean; content?: {type:string; text?:string}[]}) {
      if (closed || typeof id !== 'string' || !id) { invalid = true; return }
      if (start) {
        if (ids.has(id)) invalid = true
        assertions.add(id)
        ids.set(id,null)
        return
      }
      const part = result?.content?.[0]
      if (!assertions.delete(id) || !ready || status !== 'completed' || result?.isError || result?.is_error ||
          result?.content?.length !== 1 || part?.type !== 'text' || !part.text || !receipts.delete(part.text))
        invalid = true
    },
    release(text: string) {
      if (closed || packet) throw Error('候选放行已失效')
      if (!intact()) throw Error('候选等待脚本已变化')
      packet = text.replaceAll('\r\n', '\n') + '\nready-' + randomUUID()
      publish?.(packet)
      for (const wake of waiting) wake()
    },
    lost() {
      if (ready) invalid = true
    },
    allow(start: boolean, id: unknown, command: string, ok: boolean, output: unknown) {
      if (closed) return false
      if (typeof id !== 'string' || !id) {
        if (ready) invalid = true
        return false
      }
      if (start) {
        if (ids.has(id)) {
          invalid = true
          return false
        }
        const wait = commands.has(command.replace(/^node\.exe /i, 'node ').replaceAll('\\', '/'))
        if (wait && !intact()) invalid = true
        ids.set(id, ready || wait ? { command, wait } : false)
        return ready && !wait
      }
      const entry = ids.get(id)
      ids.set(id, null)
      if (ready && (entry == null || (entry && entry.command !== command))) invalid = true
      if (!entry || entry.command !== command) return false
      if (!entry.wait) return ready
      // Some shells include profile diagnostics from stderr. Only tolerate
      // whole lines before a complete packet ending in the current nonce.
      const result = typeof output === 'string' ? output.replaceAll('\r\n', '\n').trimEnd() : ''
      if (!ready && packet && ok && intact() && ('\n' + result).endsWith('\n' + packet)) {
        ready = true
        opened()
      }
      return false
    },
    assertReady() {
      if (closed || !ready) throw Error('缺少本轮合并候选与增量证据的完整接收凭据')
      if (invalid || assertions.size || receipts.size || [...ids.values()].some(entry => entry && !entry.wait))
        throw Error('候选放行后命令事件不完整，无法核实全部检查')
    },
    close() {
      closed = true
      for (const wake of waiting) wake()
      cleanup?.()
    },
  }
}
