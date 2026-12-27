import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { git, runtimeDir, type Repo } from './workspace.js'
import { scopeMatcher, type Scope } from './scope.js'

export function stamp(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return ''
  try {
    const win = process.platform === 'win32'
    return execFileSync(
      win ? 'powershell.exe' : 'ps',
      win
        ? [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '[Diagnostics.Process]::GetProcessById(' + pid + ').StartTime.ToUniversalTime().Ticks',
          ]
        : ['-p', String(pid), '-o', 'lstart='],
      { encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
  } catch {
    return ''
  }
}
export function live(pid: number, started?: string) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
  if (!started) return true
  const now = stamp(pid)
  return !now || started === now
}
export function stopTree(pid: number) {
  if (process.platform === 'win32')
    spawnSync('taskkill.exe', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 6000 })
  else
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      /* already exited */
    }
}

// Git decides what is dirty. Project the same observation into independent views.
// Keep the original full digest format so pending work can survive a CLI upgrade.
const sharedInputs = [
  '.agent-workflow/config.yaml',
  '.agent-workflow/config.json',
  'AGENTS.md',
  'CLAUDE.md',
  '.comet/config.yaml',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'go.mod',
  'go.sum',
  'Cargo.toml',
  'Cargo.lock',
  'pyproject.toml',
  'uv.lock',
  '.gitattributes',
  '.gitignore',
]
function deliveryInputs(owns: string[]) {
  const inputs = new Set([...owns, ...sharedInputs])
  for (const target of owns) {
    let parent = path.posix.dirname(target)
    while (parent !== '.' && parent !== '/') {
      for (const name of sharedInputs) inputs.add(parent + '/' + name)
      parent = path.posix.dirname(parent)
    }
  }
  return [...inputs]
}

function staged(omit: string[] = [], include?: string[], noRenames = false) {
  return [
    'diff', '--cached', '--raw', '--no-abbrev', '-z',
    ...(noRenames ? ['--no-renames'] : []),
    '--',
    ...(include ? include.map((p) => ':(top,literal)' + p) : ['.']),
    ...[runtimeDir, ...omit].map((p) => ':(top,exclude,literal)' + p),
  ]
}
const changed = [
  'ls-files', '--modified', '--deleted', '--others', '--exclude-standard',
  '-z', '--', '.', ':(top,exclude,literal)' + runtimeDir,
]
// Even a literal Git pathspec includes descendants. Project explicit grants
// against actual index paths. Split cross-scope renames into deletion/addition
// so the digest for one owner does not depend on the other side of a rename.
function stagedProjection(r: Repo, raw: string) {
  let fields: string[] | undefined
  return (matches: (path: string) => boolean, omit = false) => {
    fields ??= (/ [RC]\d+\0/.test(raw) ? git(r.root, ...staged([], undefined, true)) : raw).split('\0')
    let index = ''
    for (let i = 0; i < fields.length - 1; i += 2) {
      const name = fields[i + 1]
      if (!fields[i].startsWith(':') || !name) throw Error('暂存区路径记录无效')
      if (matches(name) !== omit) index += fields[i] + '\0' + name + '\0'
    }
    return index
  }
}
type Phase = 'before' | 'after' | 'review'
type Grant = Scope | string[]
export function capture(r: Repo, owns?: Grant, phase: Phase = 'after') {
  return project(r, owns, phase, git(r.root, ...staged()))
}

// Reuse only the Git listings for this locked publication. Each owner still
// gets a separate path-scoped index digest and a fresh content comparison.
export function captureDeliveries(r: Repo, scopes: Grant[], expected: string) {
  const index = git(r.root, ...staged())
  const files = git(r.root, ...changed)
  const projection = stagedProjection(r, index)
  return scopes.map((scope) => {
    const view = project(r, scope, 'review', index, files, projection)
    if (!view.delivery || view.full !== expected) throw Error('写回后工作区已变化，无法确认交付')
    return view.delivery
  })
}

const exec = promisify(execFile)
// Worker boundaries already await I/O. Keep synchronous callers inside dispatch.lock synchronous.
export async function captureWorker(r: Repo, owns?: Grant, phase: Phase = 'after') {
  const read = (args: string[]) =>
    exec('git', ['-C', r.root, ...args], { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  // A failed read must not leave the sibling Git process using a checkout
  // when the scheduler starts rollback or cleanup.
  const [index, files] = await Promise.allSettled([read(staged()), read(changed)])
  if (index.status === 'rejected') throw index.reason
  if (files.status === 'rejected') throw files.reason
  return project(r, owns, phase, index.value.stdout, files.value.stdout)
}

function project(r: Repo, grant: Grant | undefined, phase: Phase, raw: string, names?: string,
  projection = stagedProjection(r, raw)) {
  const digest = (index: string) => createHash('sha256').update(index).update('\0')
  const full = digest(raw)
  const legacy = Array.isArray(grant)
  const owns = legacy ? grant : grant?.owns
  const exclude = owns?.length && phase !== 'review' ? scopeMatcher(grant!) : undefined
  const outside = exclude ? digest(!raw ? '' : legacy ? git(r.root, ...staged(owns)) : projection(exclude, true)) : undefined
  const paths = owns?.length && phase !== 'before' ? deliveryInputs(owns) : undefined
  const include = paths && scopeMatcher(legacy ? paths : { owns: paths, directories: grant?.directories })
  // Git emits the complete literal paths (including both sides of renames) with -z.
  // Avoid expanding every possible ancestor config into the Windows command line.
  const stagedInputs = legacy && raw && paths ? paths.filter((p) => raw.includes(p)) : []
  const delivery = include ? digest(!legacy ? projection(include)
    : stagedInputs.length ? git(r.root, ...staged([], stagedInputs)) : '') : undefined
  names ??= git(r.root, ...changed)
  const buf = Buffer.allocUnsafe(128 * 1024)
  for (const n of new Set(names.split('\0').filter(Boolean))) {
    const p = path.join(r.root, n),
      st = fs.lstatSync(p, { throwIfNoEntry: false })
    const sinks = [full]
    if (outside && !exclude!(n)) sinks.push(outside)
    if (delivery && include!(n)) sinks.push(delivery)
    const feed = (value: string | Buffer) => {
      for (const sink of sinks) sink.update(value)
    }
    feed(JSON.stringify([n, st?.mode, st?.size]))
    if (st?.isSymbolicLink()) feed(fs.readlinkSync(p))
    else if (st?.isFile()) {
      const fd = fs.openSync(p, 'r')
      try {
        let read
        while ((read = fs.readSync(fd, buf)) > 0) feed(buf.subarray(0, read))
      } finally {
        fs.closeSync(fd)
      }
    }
  }
  return { full: full.digest('hex'), outside: outside?.digest('hex'), delivery: delivery?.digest('hex') }
}

export function snapshot(r: Repo) {
  return capture(r).full
}

// The isolated Git view can differ from the caller's global excludes. Bind
// every reported path to the very listing used to compute the receipt hash.
export function unstagedSnapshot(r: Repo, expected: Set<string>) {
  const index = git(r.root, ...staged())
  if (index) return
  const names = git(r.root, ...changed)
  const seen = new Set(names.split('\0').filter(Boolean))
  if (seen.size !== expected.size || [...seen].some(n => !expected.has(n))) return
  return project(r, undefined, 'review', index, names).full
}
export function classify(stderr: string) {
  const line =
    stderr
      .trim()
      .split(/\r?\n/)
      .at(-1)
      ?.replace(/\x1b\[[\d;]*m/g, '')
      .trim() ?? ''
  if (
    /^(?:AGY_ERROR:|ERROR[: ]+|stream (?:error|disconnected)|unexpected status|429\b|RESOURCE_EXHAUSTED|(?:you.ve hit your |you (?:have )?exceeded your |individual )?(?:usage limit|rate limit|quota)|insufficient_quota)/i.test(
      line,
    ) &&
    /\b429\b|RESOURCE_EXHAUSTED|rate[ _-]limit|usage[ _-]limit|(?:quota[ _-](?:exceeded|reached|exhausted))|insufficient_quota|exceeded your.*quota/i.test(
      line,
    )
  )
    return 'quota'
  if (
    /^(?:error[: ]+)?(?:(?:the |selected |requested )?model\b.*\bat capacity|capacity|server busy|overloaded|temporarily unavailable)(?:[ .,:!]|$)/i.test(
      line,
    )
  )
    return 'capacity'
  return 'error'
}
