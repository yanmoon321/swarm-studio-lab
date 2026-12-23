import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { file, save } from './workspace.js'

// Runs as a read-only Node command. No host handles, project imports, model
// polling, or context history. watch is a hint, including on Windows.
function waitForCandidate(target: string, ms: number) {
  const fs: typeof import('node:fs') = require('node:fs')
  let watch: import('node:fs').FSWatcher | undefined
  let done = false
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
      if (!['ENOENT', 'EBUSY', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) finish()
    }
  }
  try {
    watch = fs.watch(require('node:path').dirname(target), read)
    watch.on('error', () => watch?.close())
  } catch { /* polling fallback */ }
  read()
}

export function reviewGate(dir: string, timeout: number, opened: () => void) {
  const script = file(dir, 'wait-' + randomUUID() + '.cjs')
  const target = script + '.ready'
  const name = script.replaceAll('\\', '/')
  const single = "'" + name.replaceAll("'", "''") + "'"
  const commands = new Set([single, '"' + name + '"', name].map(p => 'node ' + p))
  save(script, "'use strict'\n;(" + waitForCandidate.toString() + ')(...' + JSON.stringify([target, timeout * 1000]) + ')\n')
  // Mark each execution by its start, never by the moment its output arrived.
  // false = began before the merge, null = already completed. Neither can
  // be used as evidence for a new command, even if its text is identical.
  const ids = new Map<string, { command: string; wait: boolean } | false | null>()
  let packet: string | undefined
  let ready = false
  let closed = false
  let invalid = false
  return {
    command: 'node ' + single,
    release(text: string) {
      if (closed || packet) throw Error('候选放行已失效')
      packet = text.replaceAll('\r\n', '\n') + '\nready-' + randomUUID()
      save(target, packet + '\n')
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
      if (!ready && packet && ok && ('\n' + result).endsWith('\n' + packet)) {
        ready = true
        opened()
      }
      return false
    },
    assertReady() {
      if (closed || !ready) throw Error('缺少本轮合并候选与增量证据的完整接收凭据')
      if (invalid || [...ids.values()].some(entry => entry && !entry.wait))
        throw Error('候选放行后命令事件不完整，无法核实全部检查')
    },
    close() {
      closed = true
      try { fs.rmSync(script, { force: true }) }
      finally { fs.rmSync(target, { force: true }) }
    },
  }
}
