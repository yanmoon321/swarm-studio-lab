// This worker never runs a guest. It materializes disposable files without
// blocking the host event loop or inheriting a source file's permissions.
import fs from 'node:fs'
import path from 'node:path'
import { availableParallelism } from 'node:os'
import { Worker, workerData } from 'node:worker_threads'

const refused = () => Error('不能安全投影 Windows 沙箱文件')
function inside(base: string, file: string) {
  const rel = path.relative(base, file)
  return !!rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

// All files are new objects with inherited permissions. Never copy their
// security descriptors, ADS, hard link identities or absolute link targets.
type Pair = [string, string]
type Budget = { deadline: number; cancel: Int32Array; volume: BigInt64Array<SharedArrayBuffer> }
type Batch = Budget & { pairs: Pair[]; compare?: boolean }
function writer({ deadline, cancel, volume }: Budget, compare = false) {
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const mirror = compare ? Buffer.allocUnsafe(buffer.length) : undefined
  return (src: string, dst: string) => {
    if (Atomics.load(cancel, 0) || Date.now() >= deadline) throw refused()
    const st = fs.lstatSync(src, { bigint: true })
    if (
      !st.isFile() ||
      st.size > 512n * 1024n * 1024n ||
      fs.realpathSync.native(src) !== src ||
      Atomics.add(volume, 0, st.size) + st.size > 2n * 1024n * 1024n * 1024n
    )
      throw refused()
    const input = fs.openSync(src, 'r')
    try {
      const opened = fs.fstatSync(input, { bigint: true })
      if (opened.dev !== st.dev || opened.ino !== st.ino || opened.size !== st.size) throw refused()
      // A matching root timestamp and lockfile do not attest to transitive
      // dependencies. Pin both streams and compare every byte on each reuse.
      const prior = compare ? fs.lstatSync(dst, { bigint: true }) : undefined
      if (prior && (!prior.isFile() || prior.nlink !== 1n || prior.size !== st.size ||
          fs.realpathSync.native(dst) !== dst)) throw refused()
      const out = fs.openSync(dst, compare ? 'r' : 'wx')
      try {
        function checkCopy() {
          if (!prior) return
          const actual = fs.fstatSync(out, { bigint: true })
          if (actual.dev !== prior.dev || actual.ino !== prior.ino || actual.nlink !== 1n ||
              actual.size !== prior.size || actual.mtimeNs !== prior.mtimeNs || actual.ctimeNs !== prior.ctimeNs)
            throw refused()
        }
        checkCopy()
        let left = Number(st.size)
        while (left > 0) {
          if (Atomics.load(cancel, 0) || Date.now() >= deadline) throw refused()
          const n = fs.readSync(input, buffer, 0, Math.min(buffer.length, left), null)
          if (!n) throw refused()
          if (mirror) {
            if (fs.readSync(out, mirror, 0, n, null) !== n ||
                buffer.compare(mirror, 0, n, 0, n) !== 0) throw refused()
          } else if (fs.writeSync(out, buffer, 0, n) !== n) throw refused()
          left -= n
        }
        checkCopy()
      } finally {
        fs.closeSync(out)
      }
      const after = fs.fstatSync(input, { bigint: true })
      if (after.mtimeNs !== st.mtimeNs || after.ctimeNs !== st.ctimeNs || after.size !== st.size) throw refused()
    } finally {
      fs.closeSync(input)
    }
  }
}

type Workspace = { work: string; names: Map<string, string> }
function localPackage(source: string, link: string, raw: string, physical: string, workspace: Workspace) {
  const name = workspace.names.get(physical)
  const project = path.dirname(source)
  if (!name || path.basename(source) !== 'node_modules' ||
      !inside(project, physical) || inside(source, physical)) throw refused()
  const alias = path.relative(source, link).split(path.sep).join('/')
  if (alias !== name && alias !== '.pnpm/node_modules/' + name) throw refused()
  // Reject indirect aliases. A local pnpm link names a manifest, never a
  // directory to copy from the host. Only the staged candidate can be used.
  if (raw !== physical && raw !== path.relative(path.dirname(link), physical)) throw refused()
  const dest = path.join(workspace.work, path.relative(project, physical))
  if (!inside(workspace.work, dest) || !fs.lstatSync(path.join(dest, 'package.json')).isFile())
    throw refused()
  return dest
}

function projection(deadline: number, cancel: Int32Array) {
  const budget = { deadline, cancel, volume: new BigInt64Array(new SharedArrayBuffer(8)) }
  const copyFile = writer(budget)
  let entries = 0
  function count() {
    if (++entries > 200000 || Atomics.load(cancel, 0) || Date.now() >= deadline) throw refused()
  }
  function copy(src: string, dst: string) {
    count()
    copyFile(src, dst)
  }
  // Only the owner enumerates entries, creates directories, counts files and
  // installs internal dependency junctions. Helpers have no guest or IPC input.
  async function flush(pairs: Pair[], compare: boolean, transfer: ReturnType<typeof writer>) {
    const width = Math.min(4, availableParallelism(), 1 + Math.floor(pairs.length / 256))
    if (width === 1) {
      for (const [src, dst] of pairs) transfer(src, dst)
      return
    }
    const jobs: Promise<void>[] = []
    const stop = () => Atomics.store(cancel, 0, 1)
    try {
      const lanes = Array.from({ length: width }, () => [] as Pair[])
      pairs.forEach((pair, i) => lanes[i % width].push(pair))
      for (const part of lanes.slice(1)) {
        const data: Batch = { ...budget, pairs: part, compare }
        const worker = new Worker(new URL(import.meta.url), { workerData: data, execArgv: [] })
        jobs.push(new Promise<void>((resolve) => {
          worker.once('error', stop)
          worker.once('exit', (code) => {
            if (code) stop()
            resolve()
          })
        }))
      }
      for (const [src, dst] of lanes[0]) transfer(src, dst)
    } catch {
      stop()
    }
    // Never let the parent clean its tree while a helper might be writing.
    await Promise.all(jobs)
    if (Atomics.load(cancel, 0) || Date.now() >= deadline) throw refused()
  }
  async function tree(source: string, destination: string, type: 'project' | 'packages' | 'python',
    prepared = false, compare = false, workspace?: Workspace) {
    if (
      !fs.lstatSync(source).isDirectory() ||
      fs.realpathSync.native(source) !== source ||
      inside(source, destination)
    )
      throw refused()
    const transfer = compare ? writer(budget, true) : copyFile
    const links: { base: string; target: string; dest: string }[] = []
    const pairs: Pair[] = []
    let queued = 0
    function schedule(src: string, dst: string) {
      count()
      // Keep small inputs serial and bound the queue by UTF-16 path length.
      if (type === 'python' || entries <= 128 || queued + src.length + dst.length > 8 * 1024 * 1024)
        return transfer(src, dst)
      pairs.push([src, dst])
      queued += src.length + dst.length
    }
    function visit(src: string, dst: string, depth: number) {
      count()
      if (depth > 96 || fs.realpathSync.native(src) !== src) throw refused()
      if (compare || (prepared && !depth)) {
        if (!fs.lstatSync(dst).isDirectory() || fs.realpathSync.native(dst) !== dst) throw refused()
        if (!compare && fs.readdirSync(dst).length) throw refused()
      } else fs.mkdirSync(dst)
      const names = compare ? new Set(fs.readdirSync(dst)) : undefined
      for (const child of fs.readdirSync(src, { withFileTypes: true })) {
        const name = child.name
        if (/^\.git$/i.test(name)) continue
        if (names && !names.delete(name)) throw refused()
        if (/[:\\/]|[. ]$/.test(name)) throw refused()
        if (
          type === 'python' &&
          /^(?:__pycache__|site-packages|test|tests|idlelib|tkinter|turtledemo|ensurepip)$/i.test(name)
        )
          continue
        const from = path.join(src, name),
          to = path.join(dst, name)
        if (child.isSymbolicLink()) {
          if (type !== 'packages') throw refused()
          const raw = fs.readlinkSync(from)
          const physical = path.resolve(path.dirname(from), raw)
          if (!inside(source, physical)) {
            if (!workspace || compare) throw refused()
            const target = localPackage(source, from, raw, physical, workspace)
            if (fs.realpathSync.native(from) !== physical || !fs.lstatSync(physical).isDirectory()) throw refused()
            count()
            links.push({ base: workspace.work, target, dest: to })
            continue
          }
          const target = fs.realpathSync.native(from)
          if (!inside(source, target)) throw refused()
          if (fs.lstatSync(target).isFile()) schedule(target, to)
          else {
            count()
            links.push({ base: destination, target: path.join(destination, path.relative(source, target)), dest: to })
          }
        } else if (child.isDirectory()) visit(from, to, depth + 1)
        else if (type !== 'python' || /\.(?:py|dll|pyd|pem|txt|dat)$/i.test(name)) schedule(from, to)
      }
      if (names?.size) throw refused()
    }
    visit(source, destination, 0)
    if (pairs.length) await flush(pairs, compare, transfer)
    for (const { base, target, dest } of links) {
      if (
        Atomics.load(cancel, 0) || Date.now() >= deadline ||
        !inside(base, target) ||
        fs.realpathSync.native(target) !== target ||
        !fs.lstatSync(target).isDirectory()
      )
        throw refused()
      if (compare) {
        if (!fs.lstatSync(dest).isSymbolicLink() || fs.readlinkSync(dest) !== target ||
            fs.realpathSync.native(dest) !== target) throw refused()
      } else fs.symlinkSync(target, dest, 'junction')
    }
  }
  return { copy, tree }
}

type Plan = {
  dir: string
  runtime: string
  image?: string
  root?: string
  packages?: string
  workspaces?: Map<string, string>
  snapshot?: string
  compare?: boolean
  node: boolean
  deadline: number
  cancel: Int32Array
}
async function stage(plan: Plan) {
  const { dir, runtime, image, root, packages, node, deadline, cancel, snapshot, compare } = plan
  const bin = path.join(dir, 'bin'),
    work = snapshot ? path.join(snapshot, path.basename(dir)) : path.join(dir, 'work'),
    deps = path.join(snapshot ?? dir, 'node_modules')
  const { tree, copy } = projection(deadline, cancel)
  const host = path.dirname(runtime)
  if ((root && inside(root, runtime)) || (packages && inside(packages, runtime))) throw refused()
  if (!image) {
    // No project or mutable state in the shared runtime.
    if (root || packages) throw refused()
    fs.mkdirSync(bin)
    if (node) {
      copy(runtime, path.join(bin, 'node.exe'))
      return
    }
    for (const folder of ['Lib', 'DLLs']) await tree(path.join(host, folder), path.join(bin, folder), 'python')
    copy(runtime, path.join(bin, 'python.exe'))
    let library = ''
    for (const name of fs.readdirSync(host)) {
      if (!/^(?:python3(?:\d\d)?|vcruntime140(?:_1)?)\.dll$/i.test(name)) continue
      copy(path.join(host, name), path.join(bin, name))
      if (/^python3\d\d\.dll$/i.test(name)) library = name.slice(0, -4)
    }
    if (!library) throw refused()
    fs.writeFileSync(path.join(bin, library + '._pth'), '.\nLib\nDLLs\n', { flag: 'wx' })
    return
  }
  if (snapshot) {
    if (!node || !root || !packages || plan.workspaces || inside(root, snapshot) || inside(packages, snapshot) ||
        !fs.lstatSync(snapshot).isDirectory() || fs.realpathSync.native(snapshot) !== snapshot) throw refused()
    const children = fs.readdirSync(snapshot)
    if (children.length !== (compare ? 2 : 1) || !children.includes(path.basename(dir)) ||
        (compare && !children.includes('node_modules'))) throw refused()
  } else if (compare) throw refused()
  if (root) await tree(root, work, 'project', !!snapshot)
  else fs.mkdirSync(work)
  const workspace = node && root && plan.workspaces ? { work, names: plan.workspaces } : undefined
  if (packages) await tree(packages, deps, 'packages', false, compare, workspace)
}

const input: Batch | Plan = workerData
if ('pairs' in input) {
  try {
    const copyFile = writer(input, input.compare)
    for (const [src, dst] of input.pairs) copyFile(src, dst)
  } catch {
    Atomics.store(input.cancel, 0, 1)
    throw refused()
  }
} else await stage(input)
