import type { Host } from './host-context.js'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
export function studioHome() {
  const base = process.env.SWARM_STUDIO_HOME || path.join(homedir(), '.swarm-studio')
  if (!path.isAbsolute(base)) throw Error('SWARM_STUDIO_HOME 必须为绝对路径')
  return base
}
export const swarmBinary = path.join(path.dirname(cli), 'agent-workflow-swarm' + (process.platform === 'win32' ? '.exe' : ''))
export const templates = fileURLToPath(new URL('../templates/', import.meta.url))
export const skillsDir = fileURLToPath(new URL('../skills/', import.meta.url))
export const skill = path.join(skillsDir, 'agent-workflow')
export const meta = '.agent-workflow'
export const projectYaml = (root: string) => file(root, meta + '/config.yaml')
export const projectJson = (root: string) => file(root, meta + '/config.json')
export const hasConfig = (root: string) =>
  fs.existsSync(projectYaml(root)) || fs.existsSync(projectJson(root))
export const runtimeDir = meta + '/runtime'
// Shared reviewable documents, machine data, and local runtime have different lifetimes.
const workflow = 'docs/workflow'
export const records = {
  root: workflow,
  history: workflow + '/archive',
  tasks: workflow + '/tasks',
  backlog: workflow + '/backlog.md',
  notes: workflow + '/knowledge',
  catalog: meta + '/modules.json',
  retired: meta + '/archive/modules',
  legacyIndex: 'docs/AI-NOTES.md',
  legacyLogs: ['workflow/history', 'docs/worklog'],
  legacyNotes: ['workflow/notes', 'docs/ai-notes'],
  legacyHandoffs: ['workflow/handoff', 'docs/handoff'],
  legacyBacklogs: ['workflow/BACKLOG.md', 'docs/BACKLOG.md'],
} as const
export function isTaskPath(name: string) {
  const rel = name.toLowerCase()
  return (
    !rel.split('/').some((s) => !s || s === '..' || s === '.') &&
    [records.tasks, meta + '/tasks'].some(
      (dir) => rel.startsWith(dir + '/') && /^[^:\r\n]+\.md$/.test(rel.slice(dir.length + 1)),
    )
  )
}
export function git(dir: string, ...args: string[]) {
  const result = execFileSync('git', ['-C', dir, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return args.includes('-z') ? result : result.trim()
}
function locate(cwd: string) {
  try {
    return git(cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir')
  } catch (error) {
    const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: string }
    if (code === 'ENOENT') throw Error('未找到 Git，请先安装并确认它在 PATH 中')
    if (/not a git repository/i.test(stderr ?? ''))
      throw Error('当前目录不在 Git 项目中，请进入项目目录。新项目先运行 git init')
    throw error
  }
}
export function repo(cwd = process.cwd()) {
  const [top, common] = locate(cwd).split(/\r?\n/)
  const root = fs.realpathSync(top),
    shared = fs.realpathSync(common)
  let home = root
  if (path.relative(shared, path.join(root, '.git')) !== '') {
    // A linked checkout shares the primary checkout's runtime. Never put it in a bare Git directory.
    const first = git(root, 'worktree', 'list', '--porcelain', '-z')
      .split('\0', 1)[0]
      .slice('worktree '.length)
    if (path.relative(shared, first) !== '') home = fs.realpathSync(first)
  }
  const external = localState(root, home, shared)
  return { root, shared, state: external, external }
}

function localState(root: string, home: string, shared: string) {
  const base = studioHome()
  const data = path.resolve(base)
  for (const p of [root, home, shared]) {
    const rel = path.relative(p, data)
    if (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..') throw Error('本机数据目录须位于工作区外')
  }
  // Reject links before crossing into another user or a checkout through a junction.
  const drive = path.parse(data).root
  if (data === drive) throw Error('请指定专用的本机数据目录')
  file(drive, path.relative(drive, data))
  const st = fs.statSync(shared, { bigint: true })
  const dir = process.platform === 'win32' ? shared.toLowerCase() : shared
  const key = hash([dir, st.dev, st.ino, st.birthtimeNs].join('\0')).slice(0, 32)
  return file(data, 'workspaces/' + key)
}
export type Repo = ReturnType<typeof repo> & { host?: Host }
export function file(root: string, name: string) {
  if (!name || path.isAbsolute(name) || /[\r\n\0]/.test(name)) throw Error('需要项目相对路径')
  const dst = path.resolve(root, name),
    rel = path.relative(root, dst)
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel.split(path.sep).some((x) => x === '..' || x.toLowerCase() === '.git')
  )
    throw Error('路径越界 ' + name)
  let base = root
  for (const el of rel.split(path.sep)) {
    base = path.join(base, el)
    if (fs.lstatSync(base, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('跳过符号链接 ' + name)
  }
  return dst
}
export const text = (f: string) => fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')
export const json = (obj: unknown) => JSON.stringify(obj, null, 2) + '\n'
export const hash = (s: string) => createHash('sha256').update(s).digest('hex')
export function save(f: string, s: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 })
  const tmp = f + '.' + randomUUID()
  fs.writeFileSync(tmp, s, { mode, flag: 'wx' })
  try {
    // Windows can briefly deny replacing a job record while a status reader has it open.
    // Retry only the rename so neither the worker nor the write is repeated.
    for (let wait = 10; ; wait *= 2) {
      try {
        fs.renameSync(tmp, f)
        break
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform !== 'win32' || wait > 160 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? ''))
          throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
      }
    }
  } catch (error) {
    // A successful rename already consumed the temporary file.
    fs.rmSync(tmp, { force: true })
    throw error
  }
}
export function parse(f: string) {
  return JSON.parse(text(f))
}
export function asset(root: string, name: string) {
  const local = file(root, meta + '/' + name)
  return fs.existsSync(local) ? local : file(skill, 'assets/' + name)
}
export function locked<T>(state: string, fn: () => T) {
  fs.mkdirSync(state, { recursive: true, mode: 0o700 })
  const lock = path.join(state, 'dispatch.lock')
  const end = Date.now() + 10000
  while (true) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      if (Date.now() >= end) throw Error('等待派发锁超时。请确认没有派发器运行后检查 ' + lock)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  }
  try {
    // A caller that waited for an upgrade must not resume writes against the old copy.
    if (
      path.basename(state) === 'runtime' &&
      path.basename(path.dirname(state)) === meta &&
      repo(state).state !== state
    )
      throw Error('运行目录已切换，请重新执行')
    return fn()
  } finally {
    fs.rmdirSync(lock)
  }
}
