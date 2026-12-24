import type { Entry } from '../web/protocol.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { swarmBinary, studioHome } from './workspace.js'
import { workerId } from './actor.js'

const dir = path.join(studioHome(), 'daemon')
const web = path.resolve(path.dirname(swarmBinary), '../web/dist')
type Endpoint = { address: string; pid: number; port: number; token: string; version: number }

async function current() {
  try {
    const e: Endpoint = JSON.parse(fs.readFileSync(path.join(dir, 'endpoint.json'), 'utf8'))
    if (!/^127\.0\.0\.1:\d+$/.test(e.address) || e.version !== 1) return
    const res = await fetch('http://' + e.address + '/api/v1/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    })
    if (res.ok && ((await res.json()) as Endpoint).pid === e.pid) return e
  } catch {
    /* stale endpoint */
  }
  return undefined
}
export async function daemon() {
  const active = await current()
  if (active) return active
  if (workerId()) throw Error('执行者不能启动 daemon')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const log = fs.openSync(path.join(dir, 'daemon.log'), 'a', 0o600)
  try {
    const proc = spawn(swarmBinary, ['serve', dir, web], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log, log],
      cwd: dir,
      env: {
        SWARM_NODE: process.execPath,
        ...Object.fromEntries(
          [
            'SystemRoot',
            'WINDIR',
            'PATH',
            'TEMP',
            'TMP',
            'TMPDIR',
            'SWARM_STUDIO_PORT',
            'USERPROFILE',
            'HOME',
            'LOCALAPPDATA',
            'APPDATA',
            'ProgramFiles',
            'ProgramData',
            'ComSpec',
            'PATHEXT',
            'SystemDrive',
            'CODEX_HOME',
            'HOMEDRIVE',
            'HOMEPATH',
            'PSModulePath',
            'LANG',
            'LC_ALL',
          ]
            .filter((k) => process.env[k])
            .map((k) => [k, process.env[k]]),
        ),
      },
    })
    let failure: Error | undefined
    proc.on('error', (e) => {
      failure = e
    })
    proc.unref()
    for (let n = 0; n < 65; n++) {
      await wait(80)
      if (failure) throw failure
      const endpoint = await current()
      if (endpoint) return endpoint
    }
    throw Error('daemon 启动失败，请检查 ' + path.join(dir, 'daemon.log'))
  } finally {
    fs.closeSync(log)
  }
}
export async function connect() {
  const { port, token } = await daemon()
  const socket = net.createConnection({ host: '127.0.0.1', port })
  await once(socket, 'connect')
  socket.setNoDelay()
  return { socket, token }
}
export async function studio() {
  if (workerId()) throw Error('执行者不能启动面板')
  const e = await daemon()
  console.log('http://' + e.address)
}
export async function history(id: string, workspace: string) {
  const e = await daemon()
  const res = await fetch('http://' + e.address + '/api/v1/runs/' + id, { redirect: 'error' })
  if (!res.ok) throw Error('会话不存在')
  const rows = (await res.json()) as Entry[]
  if (rows[0]?.type !== 'start' || rows[0].workspace !== workspace) throw Error('会话不属于此工作区')
  return rows
}
