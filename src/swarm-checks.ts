import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { file, save } from './workspace.js'
import { checkName } from './swarm-work.js'
import { intactScripts, proofWrapper } from './swarm-channel.js'

// This body is serialized, never called by the host. The verifier runs it in
// its existing sandbox. No arguments or environment values select commands.
async function runChecks(root: string, commands: string[], receipt: string, budget: number) {
  const fs: typeof import('node:fs') = require('node:fs')
  const { spawn }: typeof import('node:child_process') = require('node:child_process')
  if (process.argv.length !== 2 || fs.realpathSync(process.cwd()) !== root) throw Error('检查目录或参数不符')
  for (const key of ['AGENT_WORKFLOW_SWARM_URL', 'AGENT_WORKFLOW_PROOF_URL', 'AGENT_WORKFLOW_CHECK_URL'])
    delete process.env[key]
  let passed = true
  const until = Date.now() + budget
  const limit = Math.max(256, Math.floor(8192 / commands.length))
  for (const command of commands) {
    const [name, ...args] = command.split(' ')
    const batch = process.platform === 'win32' && ['npm', 'pnpm', 'npx', 'yarn', 'tsc'].includes(name)
    const exe = batch ? process.env.SystemRoot + '\\System32\\cmd.exe' : name === 'node' ? process.execPath : name
    const timeout = until - Date.now()
    if (timeout <= 0) throw Error('必验命令超时')
    const child = spawn(exe, batch ? ['/d', '/s', '/c', command] : args, {
      shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout, killSignal: 'SIGKILL',
    })
    // Drain both streams, but keep a bounded diagnostic tail. The status and
    // private receipt have a separate budget even for a noisy project suite.
    let tail = '', trimmed = false
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => {
      tail += chunk
      if (tail.length > limit) { trimmed = true; tail = tail.slice(-limit) }
    })
    const result = await new Promise<string | number>(resolve => {
      child.once('error', e => resolve(e.message))
      child.once('close', (status, signal) => resolve(status ?? signal ?? '?'))
    })
    if (result !== 0) passed = false
    console.log(command + ' · 退出码 ' + result)
    if (tail) console.log((trimmed ? '[日志仅显示末尾]\n' : '') + tail)
  }
  if (passed) console.log(receipt)
  else process.exitCode = 1
}

export function prepareChecks(dir: string, root: string, commands: string[], relay: boolean,
  report: (command: string, ok: boolean) => void, timeoutMs = 600000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86400000) throw Error('检查期限无效')
  if (!commands.length || commands.some(c => checkName(c) !== c)) throw Error('必验命令不在执行清单内')
  const script = file(dir, 'checks-' + randomUUID() + '.cjs')
  const inner = relay ? script + '.inner.cjs' : script
  const marker = 'checked-' + randomUUID()
  const args = [fs.realpathSync(root), commands, marker, timeoutMs]
  const body = "'use strict'\n;(" + runChecks.toString() + ')(...' + JSON.stringify(args) + ").catch(() => { process.exitCode = 1 })\n"
  const files = new Map([[inner, body]])
  if (relay) files.set(script, proofWrapper(inner, 'checks', timeoutMs))
  const close = () => { for (const key of files.keys()) fs.rmSync(key, { force: true }) }
  try { for (const [key, value] of files) save(key, value) }
  catch (e) { close(); throw e }
  const path = script.replaceAll('\\', '/')
  const single = "'" + path.replaceAll("'", "''") + "'"
  const accepted = new Set([path, single, '"' + path + '"'].map(p => 'node ' + p))
  return {
    script, close,
    instruction: '下行由运行时生成，在当前只读权限内原样单独运行，一次按序执行上述全部必验命令。直接另跑不能替代本轮凭据。\nnode ' + single,
    matches: (cmd: string) => accepted.has(cmd.replace(/^node\.exe /i, 'node ').replaceAll('\\', '/')),
    completed(ok: boolean, output: unknown, replay = false) {
      const valid = ok && !replay && intactScripts(files) && typeof output === 'string' && output.split(/\r?\n/).includes(marker)
      for (const command of commands) report(command, valid)
      return valid
    },
  }
}
