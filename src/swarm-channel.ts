import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'

// Only the probe's private markers may cross this channel. The probe checks
// the actual per-turn nonces and verifies the digest of a failed sample.
const marker = /^(?:(?:checked|replayed)-[a-f0-9-]{36}|exact-[a-f0-9-]{36}(?: [0-9,:]+)?|failed-[a-f0-9-]{36}(?: (?:context|format|expectation|module|runtime|missing|mismatch) \d{1,2} (?:-|[a-f0-9]{64})|:case [a-zA-Z0-9_-]{1,43691}))$/
const packet = z.union([
  z.strictObject({ id: z.uuid(), replay: z.boolean() }),
  z.strictObject({ id: z.uuid(), ok: z.boolean(), output: z.string() }),
])

export type ProofReceiver = (ok: boolean, output: string, replay: boolean) => void

export function proofChannel(receive: ProofReceiver) {
  // Null marks a consumed id. Track each launch separately because replay and
  // fresh assertions may finish in either order, or one may never finish.
  const attempts = new Map<string, boolean | null>()
  let closed = false, broken = false, reading = 0
  return {
    async accept(req: IncomingMessage, res: ServerResponse) {
      ++reading
      try {
        const size = Number(req.headers['content-length'])
        if (req.headers['content-type'] !== 'application/json' || !(size > 0 && size <= 65536))
          throw Error()
        const parts: Buffer[] = []
        for await (const chunk of req) parts.push(chunk)
        if (closed || !req.complete) throw Error()
        const message = packet.parse(JSON.parse(Buffer.concat(parts).toString('utf8')))
        if ('replay' in message) {
          if (attempts.has(message.id)) throw Error()
          attempts.set(message.id, message.replay)
        } else {
          const replay = attempts.get(message.id)
          const lines = message.output ? message.output.split('\n') : []
          if (replay == null || lines.length > 2 || !lines.every(line => marker.test(line))) throw Error()
          if (message.ok && (!lines[0]?.startsWith(replay ? 'replayed-' : 'checked-') ||
              (lines[1] && !lines[1].startsWith('exact-')))) throw Error()
          attempts.set(message.id, null)
          receive(message.ok, message.output, replay)
        }
        res.writeHead(204).end()
      } catch {
        broken = true
        res.writeHead(400, { connection: 'close' }).end()
      } finally {
        --reading
      }
    },
    assertComplete() {
      if (broken || reading || [...attempts.values()].some(v => v !== null))
        throw Error('独立断言回执不完整或格式错误')
    },
    close() { closed = true },
  }
}

// Serialized into a standalone CJS command run by the read-only verifier.
// Only this outer process knows the URL. Never load candidate code here.
async function runProof(script: string, marker: RegExp) {
  const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
  const { randomUUID } = require('node:crypto') as typeof import('node:crypto')
  const { request } = require('node:http') as typeof import('node:http')
  const url = process.env.AGENT_WORKFLOW_PROOF_URL
  delete process.env.AGENT_WORKFLOW_PROOF_URL
  if (!url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/proof\/[a-f0-9-]{36}$/.test(url)) throw Error()
  const id = randomUUID()
  // Never inherit a proxy dispatcher or follow a redirect with a private sample.
  const post = (data: object) => new Promise<void>((resolve, reject) => {
    const body = JSON.stringify({ id, ...data })
    request(url, {
      agent: false, method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, res => {
      res.resume()
      if (res.statusCode === 204) resolve()
      else reject(Error())
    }).on('error', reject).end(body)
  })
  const arg = process.argv[2]
  const replay = arg === '--replay'
  await post({ replay })
  let ok = false, output = '', detail = ''
  try {
    if (process.argv.length !== 3 || Buffer.byteLength(arg) > 65536) throw Error()
    if (!replay) JSON.parse(arg)
    const child = spawnSync(process.execPath, [script, arg], {
      shell: false, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 131072, timeout: 60000, killSignal: 'SIGKILL',
    })
    const passed = !child.error && child.status === 0 && !child.signal
    const lines = (passed ? child.stdout : child.stderr)?.split(/\r?\n/) ?? []
    const receipts = lines.filter(line => marker.test(line))
    output = receipts.join('\n')
    ok = passed && !!receipts[0]?.startsWith(replay ? 'replayed-' : 'checked-')
    if (!passed) {
      const label = receipts[0]?.match(/^failed-\S+ (\w+ \d+) /)?.[1] ?? ''
      detail = [label, ...lines.filter(line => !marker.test(line))].join('\n').trim()
        .replaceAll(url, '[redacted]').slice(0, 1200)
    }
  } catch {
    detail = '参数无效或探针启动失败'
  }
  await post({ ok, output })
  if (ok) console.log('独立断言通过')
  else {
    console.error('独立断言失败', detail)
    process.exitCode = 1
  }
}

export function proofWrapper(script: string): string {
  return "'use strict'\n;(" + runProof.toString() + ')(' + JSON.stringify(script) + ', ' + marker.toString() +
    ").catch(() => { console.error('独立断言回执失败'); process.exitCode = 1 })\n"
}
