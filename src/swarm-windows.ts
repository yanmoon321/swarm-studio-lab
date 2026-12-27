import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { swarmBinary } from './workspace.js'
import type { NodeDependencies } from './swarm-deps.js'

const refused = () => Error('无法建立独立的 Windows 只读沙箱')
const system = () => process.env.SystemRoot ?? 'C:\\Windows'
function launcherEnv() {
  const { TEMP, TMP, TMPDIR } = process.env
  return { SystemRoot: system(), TEMP, TMP, TMPDIR }
}

// Never select a runtime from the workspace, its PATH or a project shim.
let python: string | undefined
function registeredPython() {
  if (python) return python
  const reg = path.join(system(), 'System32', 'reg.exe')
  const query = (key: string, ...args: string[]) => {
    try {
      return execFileSync(reg, ['query', key, ...args], {
        cwd: system(),
        env: launcherEnv(),
        timeout: 3000,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      return ''
    }
  }
  for (const hive of ['HKEY_CURRENT_USER', 'HKEY_LOCAL_MACHINE']) {
    const root = hive + '\\SOFTWARE\\Python\\PythonCore'
    const versions = query(root)
      .split(/\r?\n/)
      .filter((k) => k.startsWith(root + '\\') && /^3\.\d{2}$/.test(k.slice(root.length + 1)))
      .sort()
      .reverse()
    for (const version of versions) {
      const raw = query(version + '\\InstallPath', '/v', 'ExecutablePath')
      const exe = /^\s*ExecutablePath\s+REG_SZ\s+(.+?)\s*$/im.exec(raw)?.[1]
      if (exe && /^[a-z]:\\.+\\python\.exe$/i.test(exe) && fs.existsSync(exe))
        return (python = fs.realpathSync.native(exe))
    }
  }
  return undefined
}
// pnpm installs are bound to the runtime ABI. A POSIX store is a hint
// that this Windows job needs the Linux toolchain. Never use the path as
// a mount, interpreter, executable or source of permission.
export function posixPnpm(packages?: string) {
  if (!packages) return false
  const name = path.join(packages, '.modules.yaml')
  const entry = fs.lstatSync(name, { throwIfNoEntry: false })
  if (!entry?.isFile() || entry.size > 4 * 1024 * 1024 || fs.realpathSync.native(name) !== name) return false
  // Only called for explicitly authorized node_modules. pnpm may hard-link
  // any file in that tree. Pin the file before reading the ABI hint.
  const fd = fs.openSync(name, 'r')
  let data: string
  try {
    const actual = fs.fstatSync(fd)
    if (
      !actual.isFile() ||
      actual.ino !== entry.ino ||
      actual.dev !== entry.dev ||
      actual.size !== entry.size
    )
      return false
    data = fs.readFileSync(fd, 'utf8')
  } finally {
    fs.closeSync(fd)
  }
  if (!data.trimStart().startsWith('{')) return /^storeDir:[ \t]+['"]?\/[^/]/m.test(data)
  try {
    const store = JSON.parse(data)?.storeDir
    return typeof store === 'string' && /^\/[^/]/.test(store)
  } catch {
    return false
  }
}

export function runtimeOf(name: string) {
  if (process.platform !== 'win32' || !fs.existsSync(swarmBinary)) return
  try {
    if (name === 'node') return fs.realpathSync.native(process.execPath)
    if (name === 'python3' || name === 'python') return registeredPython()
  } catch {
    return
  }
  return undefined
}

function pinDirectory(dir: string) {
  const created = fs.lstatSync(dir, { bigint: true })
  if (!created.isDirectory() || fs.realpathSync.native(dir) !== dir) throw refused()
  return () => {
    const now = fs.lstatSync(dir, { bigint: true })
    if (created.dev !== now.dev || created.ino !== now.ino || !now.isDirectory() ||
        fs.realpathSync.native(dir) !== dir) throw refused()
  }
}

function privateTree(kind: 'image' | 'init' | 'deps' = 'init', review?: string) {
  const base = fs.realpathSync.native(os.tmpdir())
  if (!/^[a-z]:\\/i.test(base)) throw refused()
  const parent = fs.mkdtempSync(path.join(base, 'swarm-box-'))
  const entry = fs.lstatSync(parent, { bigint: true })
  let clearWork: (() => void) | undefined
  function close() {
    try {
      clearWork?.()
      clearWork = undefined
    } finally {
      clearParent()
    }
  }
  function clearParent() {
    const st = fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false })
    if (!st) return
    if (
      st.ino !== entry.ino ||
      st.dev !== entry.dev ||
      !st.isDirectory() ||
      path.dirname(parent) !== base ||
      fs.realpathSync.native(parent) !== parent
    )
      throw refused()
    fs.rmSync(parent, { recursive: true, force: true })
  }
  try {
    const args = ['sandbox-windows', kind, parent, ...(review ? [review] : [])]
    const name = execFileSync(swarmBinary, args, {
      cwd: system(),
      env: launcherEnv(),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim()
    if (!/^[a-f0-9]{32}$/.test(name)) throw refused()
    const dir = path.join(parent, name)
    if (review) {
      const work = path.join(review, name)
      const verify = pinDirectory(work)
      clearWork = () => {
        verify()
        fs.rmSync(work, { recursive: true, force: true })
      }
    }
    return { dir, close, verify: pinDirectory(dir) }
  } catch (err) {
    close()
    throw err
  }
}

// The owner checks directory identity before cleanup, including aborts
// and staging failures. The worker has stopped before cleanup begins.
function stage(data: object, signal: AbortSignal) {
  const cancel = new Int32Array(new SharedArrayBuffer(4))
  const stop = () => Atomics.store(cancel, 0, 1)
  signal.throwIfAborted()
  const worker = new Worker(new URL('./swarm-stage.js', import.meta.url), {
    workerData: { ...data, cancel },
    execArgv: [],
    env: launcherEnv(),
  })
  return new Promise<void>((resolve, reject) => {
    signal.addEventListener('abort', stop, { once: true })
    let failed = false
    worker.on('error', () => {
      failed = true
    })
    worker.once('exit', (code) => {
      signal.removeEventListener('abort', stop)
      if (failed || code || signal.aborted) reject(refused())
      else resolve()
    })
  })
}

// A single host process shares only immutable copies of trusted runtimes.
// Every call receives a new AppContainer SID, work tree and scratch.
// No guest code can install a package in the shared Python search path.
type Image = ReturnType<typeof privateTree>
const images = new Map<string, Promise<Image>>()
const cleanup = new Set<() => void>()
function runtimeImage(runtime: string, node: boolean) {
  const current = images.get(runtime)
  if (current) return current
  const init = async () => {
    const image = privateTree('image')
    cleanup.add(image.close)
    try {
      await stage({ runtime, node, dir: image.dir, deadline: Date.now() + 18000 }, AbortSignal.timeout(18000))
      return image
    } catch (error) {
      image.close()
      cleanup.delete(image.close)
      throw error
    }
  }
  const result = init()
  images.set(runtime, result)
  void result.catch(() => images.delete(runtime))
  return result
}

export async function closeWindowsImages() {
  const pending = [...images.values()]
  images.clear()
  const closed = await Promise.allSettled(
    pending.map(async (flight) => {
      const image = await flight.catch(() => undefined)
      if (!image) return
      await retryIO(image.close)
      cleanup.delete(image.close)
    }),
  )
  if (closed.some((v) => v.status === 'rejected')) throw refused()
}
if (process.platform === 'win32') {
  process.on('beforeExit', () => {
    if (images.size)
      void closeWindowsImages().catch(() => {
        process.exitCode = 1
      })
  })
  process.once('exit', () => {
    for (const close of cleanup)
      try {
        close()
      } catch {
        process.exitCode = 1
      }
  })
}

async function retryIO(action: () => void) {
  for (let attempt = 0; ; attempt++) {
    try {
      action()
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (attempt >= 7 || !code || !['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, 30 * (attempt + 1)))
    }
  }
}

// A review can lend one isolated, read-only copy to sequential Node checks.
// The key is an object created by the host, never a path or a project digest.
type Lease = { image: Image; compare: boolean; release(failed: boolean): Promise<void> }
const reviews = new WeakMap<NodeDependencies, (root: string) => Lease | undefined>()
export function reviewDependencies(deps: NodeDependencies) {
  const grant = Object.freeze({ ...deps })
  let copy: Image | undefined
  let candidate: string | undefined
  let active = false, closed = false
  async function close() {
    closed = true
    if (copy && !active) {
      await retryIO(copy.close)
      cleanup.delete(copy.close)
      copy = undefined
    }
  }
  reviews.set(grant, (root) => {
    if (closed || (candidate && root !== candidate) || grant.dir !== deps.dir) throw refused()
    candidate ??= root
    // pnpm workspace aliases refer to this invocation's private sources.
    // Their targets disappear on cleanup, so never retain these projections.
    if (grant.workspaces) return
    if (active) return // Concurrent checks still get entirely separate projections.
    const compare = !!copy
    if (!copy) {
      copy = privateTree('deps')
      cleanup.add(copy.close)
    }
    active = true
    return {
      image: copy,
      compare,
      async release(failed) {
        active = false
        if (closed || failed) await close()
      },
    }
  })
  return { grant, close }
}

// Only inspect the private projection. A nested Vite takes precedence over
// its sibling in the installation (including pnpm's virtual store).
// Vite 7's Rollup/esbuild need child pipes unavailable in this AppContainer.
function threadedVitest(deps: string) {
  function matches(dir: string, name: string, version: RegExp) {
    const file = fs.realpathSync.native(path.join(dir, 'package.json'))
    if (!file.startsWith(deps + path.sep)) return false
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 64 * 1024) return false
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
    return pkg?.name === name && typeof pkg.version === 'string' && version.test(pkg.version)
  }
  try {
    const dir = fs.realpathSync.native(path.join(deps, 'vitest'))
    if (!matches(dir, 'vitest', /^[45]\./)) return false
    const nested = path.join(dir, 'node_modules', 'vite')
    return matches(fs.existsSync(nested) ? nested : path.join(path.dirname(dir), 'vite'), 'vite', /^8\./)
  } catch {
    return false // An unknown installation keeps the normal fixed tool command.
  }
}

// A preserved pnpm alias otherwise resolves "../sibling" relative to
// node_modules. For project commands also let pnpm's installed packages
// resolve their own private dependencies from their staged physical paths.
// Never put host paths, package names or task inputs into this preload.
const modulePaths = (store: boolean) => 'data:text/javascript,' + encodeURIComponent(`
import { registerHooks } from 'node:module'
import { realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve, sep } from 'node:path'
const root = pathToFileURL(process.cwd() + sep).href
const modules = pathToFileURL(resolve('..','node_modules') + sep).href
const store = ${store} && pathToFileURL(resolve('..','node_modules','.pnpm') + sep).href
registerHooks({resolve(specifier, context, next) {
  const result = next(specifier, context)
  if (!result.url.startsWith(modules)) return result
  const url = new URL(result.url)
  const actual = pathToFileURL(realpathSync.native(fileURLToPath(url)))
  if (!actual.href.startsWith(root) && !(store && actual.href.startsWith(store))) return result
  url.pathname = actual.pathname
  return { ...result, url: url.href }
}})
`)

export async function windowsBox(
  runtime: string,
  root: string | undefined,
  packages: string | undefined,
  command: string[],
  deadline: number,
  signal: AbortSignal,
  grant?: NodeDependencies,
) {
  if (grant && packages !== grant.dir) throw refused()
  const node = command[0] === 'node'
  const image = await runtimeImage(runtime, node)
  signal.throwIfAborted()
  if (Date.now() >= deadline) throw refused()
  const lease = node && root && grant ? reviews.get(grant)?.(root) : undefined
  const snapshot = lease?.image.dir
  let box: Image | undefined
  async function dispose(failed: boolean) {
    try {
      if (box) await retryIO(box.close)
    } catch (error) {
      failed = true
      throw error
    } finally {
      await lease?.release(failed)
    }
  }
  try {
    lease?.image.verify()
    box = privateTree('init', snapshot)
    const { dir } = box
    const work = snapshot ? path.join(snapshot, path.basename(dir)) : path.join(dir, 'work')
    const deps = path.join(snapshot ?? dir, 'node_modules')
    await stage({
      dir, root, runtime, image: image.dir, packages, deadline, node, snapshot, compare: lease?.compare,
      workspaces: node && root ? grant?.workspaces : undefined,
    }, signal)
    lease?.image.verify()
    const args = command.slice(1).map((arg) => {
      if (arg === '--allow-fs-read=/work') return '--allow-fs-read=' + work
      if (packages && arg === '--allow-fs-read=/node_modules') return '--allow-fs-read=' + deps
      if (packages && ['/node_modules/typescript/bin/tsc', '/node_modules/vitest/vitest.mjs'].includes(arg))
        return path.join(snapshot ?? dir, arg.slice(1))
      return arg
    })
    // LPAC cannot stat the drive root. Never grant access to host ancestors
    // for module resolution. Guest paths are canonicalized by the worker.
    const vitest = node && command[1] === '/node_modules/vitest/vitest.mjs'
    const threaded = vitest && root && grant && threadedVitest(deps)
    if (node) {
      if (root && grant) {
        const store = (threaded || !command[1]?.startsWith('/node_modules/')) &&
          fs.lstatSync(path.join(work,'pnpm-lock.yaml'), { throwIfNoEntry: false })?.isFile() === true &&
          fs.lstatSync(path.join(deps,'.pnpm'), { throwIfNoEntry: false })?.isDirectory() === true
        if (store || grant.workspaces) args.unshift('--import', modulePaths(store))
      }
      args.unshift('--preserve-symlinks', '--preserve-symlinks-main')
    } else {
      // ._pth pins the Python installation to this trusted copy. Only the
      // ordinary module runner and self-test stdin import the current tree.
      if (!args.includes('-I')) {
        const init = 'import sys,os;sys.path.insert(0,os.getcwd());'
        if (args.at(-1) === '-')
          args.splice(-1, 1, '-c', init + 'exec(compile(sys.stdin.buffer.read(),"<stdin>","exec"))')
        else if (args[0] === '-m')
          args.splice(
            0,
            1,
            '-c',
            init +
              'import runpy;sys.argv.pop(0);runpy.run_module(sys.argv[0],run_name="__main__",alter_sys=True)',
          )
      }
      args.unshift('-X', 'utf8', '-B')
    }
    // Each public command has its own kernel job. Avoid nested Node pipe
    // servers, which cannot be created in the global namespace from LPAC.
    if (node && command[1] === '--test') {
      const flag = process.allowedNodeEnvironmentFlags.has('--test-isolation')
        ? '--test-isolation=none'
        : '--experimental-test-isolation=none'
      args.push(flag)
    }
    if (vitest) args.push('--pool=threads', '--maxWorkers=4')
    if (threaded) {
      // Vitest supplies its own worker execArgv. Preserve those project
      // options while giving threads the same symlink policy as the main
      // guest. No host NODE_OPTIONS or project strings enter the preload.
      args.unshift('--import', 'data:text/javascript,' + encodeURIComponent(
        "process.env.NODE_OPTIONS='--preserve-symlinks --preserve-symlinks-main'"))
      // Middleware only, no listener. A literal address avoids Vite's
      // localhost DNS lookup without granting network access.
      // Load the project's config without bundling into read-only .vite-temp.
      args.push('--api.middlewareMode', '--api.host=127.0.0.1', '--configLoader=native')
    }
    const left = deadline - Date.now()
    if (left < 1) throw refused()
    signal.throwIfAborted()
    const child = spawn(
      swarmBinary,
      [
        'sandbox-windows',
        lease ? 'run-deps' : 'run',
        dir,
        image.dir,
        String(process.pid),
        String(left),
        node ? 'node' : 'python',
        ...(snapshot ? [snapshot] : []),
        ...args,
      ],
      {
        cwd: system(),
        env: launcherEnv(),
        windowsHide: true,
        shell: false,
        timeout: left + 2500,
        killSignal: 'SIGKILL',
      },
    )
    // Keep the broker alive through SID deregistration and job teardown.
    // The guard file can only request cancellation, never confer a pass.
    let emergency: ReturnType<typeof setTimeout> | undefined
    function cancel() {
      try {
        fs.writeFileSync(path.join(dir, 'cancel'), '', { flag: 'wx' })
      } catch {}
      emergency = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
      }, 2000)
      emergency.unref()
    }
    signal.addEventListener('abort', cancel, { once: true })
    child.once('close', () => {
      signal.removeEventListener('abort', cancel)
      if (emergency) clearTimeout(emergency)
    })
    if (signal.aborted) cancel()
    let closing: Promise<void> | undefined
    return { child, close: () => closing ??= dispose(signal.aborted || child.exitCode === null) }
  } catch (err) {
    await dispose(true)
    throw err
  }
}
