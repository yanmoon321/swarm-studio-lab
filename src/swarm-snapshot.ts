// Read *data* only, in a disposable worker. No package manager, hooks,
// dependency code, recursive symlink resolution, or host-side extraction.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { Worker, workerData, isMainThread, parentPort } from 'node:worker_threads'

const maxBytes = 64 * 1024 * 1024
type Entry = [string, null | number | string]
type Plan = { dir: string; deadline: number; pack: boolean; allowTree?: boolean }
export type Snapshot = { digest: string; data?: Uint8Array; tree?: boolean }

class Unsupported extends Error {}
function verify(ok: boolean) {
  if (!ok) throw Error('只读依赖在取样时已变化')
}
function same(a: fs.BigIntStats, b: fs.BigIntStats) {
  verify(
    a.dev === b.dev &&
      a.ino === b.ino &&
      a.mode === b.mode &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs,
  )
}

function capture({ dir, deadline, pack, allowTree }: Plan): Snapshot {
  // Keep the cheaper early exit for individual commands. A paired check can
  // amortize a larger image across two separate, read-only guest filesystems.
  const maxEntries = allowTree ? 12288 : 3072
  const maxFiles = allowTree ? 8192 : 864
  const header: Entry[] = []
  const blocks: Buffer[] = []
  let bytes = 0,
    executables = 0
  function visit(relative: string, depth: number) {
    if (depth > 64) throw new Unsupported()
    const from = path.join(dir, relative)
    const parent = fs.lstatSync(from, { bigint: true })
    verify(parent.isDirectory() && fs.realpathSync.native(from) === from)
    const children = fs.readdirSync(from).sort()
    if (children.length + header.length > maxEntries) throw new Unsupported()
    for (const part of children) {
      if (Date.now() >= deadline) throw Error('沙箱检查超时')
      const name = relative ? relative + '/' + part : part
      if (header.length >= maxEntries || !part || /[:\\/\x00-\x1f\ufffd]|[. ]$/.test(part) || name.length > 1024)
        throw new Unsupported()
      const file = path.join(dir, name)
      const before = fs.lstatSync(file, { bigint: true })
      if (before.isDirectory()) {
        header.push([name, null])
        visit(name, depth + 1)
      } else if (before.isSymbolicLink()) {
        const text = fs.readlinkSync(file).replaceAll('\\', '/')
        // Only relative package links. No host resolution even for a dangling link.
        if (
          !text ||
          text.length > 1024 ||
          /[:\x00-\x1f\ufffd]/.test(text) ||
          text.startsWith('/') ||
          text.startsWith('-')
        )
          throw new Unsupported()
        header.push([name, text])
      } else {
        if (!before.isFile() || blocks.length >= maxFiles || (bytes += Number(before.size)) > maxBytes)
          throw new Unsupported()
        verify(fs.realpathSync.native(file) === file)
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
        try {
          same(before, fs.fstatSync(fd, { bigint: true }))
          const data = Buffer.allocUnsafe(Number(before.size))
          for (let start = 0; start < data.length; ) {
            const n = fs.readSync(fd, data, start, data.length - start, start)
            verify(n > 0)
            start += n
          }
          same(before, fs.fstatSync(fd, { bigint: true }))
          if (
            (data.subarray(0, 4).toString('latin1') === '\x7fELF' ||
              data.subarray(0, 2).toString('latin1') === '#!') &&
            ++executables > 64
          )
            throw new Unsupported()
          blocks.push(data)
          header.push([name, data.length])
        } finally {
          fs.closeSync(fd)
        }
      }
      same(before, fs.lstatSync(file, { bigint: true }))
    }
    same(parent, fs.lstatSync(from, { bigint: true }))
  }
  visit('', 0)
  const index = Buffer.from(JSON.stringify(header) + '\n')
  if (index.length > (allowTree ? 2 * 1024 * 1024 : 512 * 1024)) throw new Unsupported()
  const hash = createHash('sha256').update(index)
  for (const b of blocks) hash.update(b)
  const digest = hash.digest('hex')
  if (!pack) return { digest }
  const data = deflateRawSync(Buffer.concat([index, ...blocks]), { level: 1 })
  // The small launcher spends one fd and five arguments per file. Count
  // directory and symlink arguments too, with space for the fixed flags.
  const tree = allowTree && (blocks.length > 864 || index.length > 512 * 1024 ||
    header.reduce((n, [,v]) => n + (v === null ? 2 : typeof v === 'string' ? 3 : 5), 0) > 8800)
  return { digest, data, ...(tree ? {tree} : {}) }
}

if (!isMainThread && workerData?.op === 'read-dependency-snapshot') {
  try {
    const result = capture(workerData)
    const transfer = result.data ? Uint8Array.from(result.data) : undefined
    parentPort!.postMessage({ ...result, data: transfer }, transfer ? [transfer.buffer] : [])
  } catch (e) {
    if (e instanceof Unsupported) parentPort!.postMessage(null)
    else throw Error('无法安全读取只读依赖')
  }
}

export async function dependencySnapshot(plan: Plan, signal: AbortSignal): Promise<Snapshot | undefined> {
  signal.throwIfAborted()
  const budget = plan.deadline - Date.now()
  if (budget <= 0) throw Error('沙箱检查超时')
  const worker = new Worker(new URL('./swarm-snapshot.js', import.meta.url), {
    workerData: { ...plan, op: 'read-dependency-snapshot' },
    execArgv: [],
    env: {},
  })
  const stop = () => {
    void worker.terminate()
  }
  const timeout = setTimeout(stop, budget)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const value = await new Promise<Snapshot | undefined>((resolve, reject) => {
      worker.once('message', (s: Snapshot | null) => resolve(s ?? undefined))
      worker.once('error', reject)
      worker.once('exit', () => reject(Error('依赖取样中断')))
    })
    signal.throwIfAborted()
    if (Date.now() >= plan.deadline) throw Error('沙箱检查超时')
    return value
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', stop)
    await worker.terminate()
    signal.throwIfAborted()
  }
}
