import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { file, hash, meta, runtimeDir } from './workspace.js'
import { generatedGuide } from './managed-instructions.js'
import { bundledSkills } from './skills.js'
import { sourceBundle, sourcePath, sourceView } from './swarm-work.js'
import { literalExamples, singleCallChain, sourceOpening } from './swarm-source.js'
import { plainLinks } from './swarm/workspace/git-links.js'

export type VerifiedBase = { current: string; check(root: string, status: string[]): boolean }

// Git normally inherits the invoking repository's index and object directories
// when launched from a hook. No such paths should reach an isolated checkout.
const gitOptions = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const execute = promisify(execFile)
function isolatedGit(cwd: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  return {
    cwd,
    env: {
      ...env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_NO_LAZY_FETCH: '1',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  }
}
export function git(cwd: string, ...args: string[]) {
  const output = execFileSync('git', [...gitOptions, ...args], {
    ...isolatedGit(cwd), stdio: ['ignore','pipe','pipe'],
  })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output)
}

// Optional project bootstrap files are outside the code attachment. Accept
// only the exact stock guide and complete bundled trees. Reject extra paths,
// including ignored files or empty directories. Never send their bodies.
function bootstrap(cwd: string, roots: ('.agents' | '.claude')[]) {
  const expected = new Map<string, string>([['AGENTS.md', generatedGuide]])
  for (const root of roots) {
    for (const [rel, src] of bundledSkills(root)) {
      const body = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n')
      expected.set(rel, body)
    }
  }
  const dirs = new Set<string>()
  for (const name of expected.keys()) {
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) dirs.add(dir)
  }
  const checked: [string, number, string][] = []
  function visit(name: string): boolean {
    const target = file(cwd, name)
    const stat = fs.lstatSync(target)
    if (dirs.has(name)) {
      if (!stat.isDirectory()) return false
      const dir = fs.opendirSync(target)
      try {
        for (let item; (item = dir.readSync());) {
          if (!visit(name + '/' + item.name)) return false
        }
      } finally { dir.closeSync() }
      return true
    }
    const content = expected.get(name)
    if (content === undefined || !stat.isFile() || stat.nlink !== 1 ||
        stat.size > 2 * Buffer.byteLength(content)) return false
    const raw = fs.readFileSync(target)
    const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
    if (body.replace(/\r\n/g, '\n') !== content) return false
    checked.push([name, stat.mode & 0o111, hash(body)])
    expected.delete(name)
    return true
  }
  if (!visit('AGENTS.md') || !roots.every(visit) || expected.size) return
  return checked.sort(([a],[b]) => a < b ? -1 : a === b ? 0 : 1)
}

export function mentionedPaths(text: string) {
  return new Set(text.match(/[\p{L}\p{N}_./-]+\.[A-Za-z0-9]+/gu)?.map(p => p.replace(/^\.\//,'')))
}

// Only exact, read-only project paths already selected by the clean map.
// Never attach mutable peer files or issue read evidence for the verifier.
export function authorReferences(root: string, plan: { files: string[]; view: string },
  writable: readonly string[], document: string) {
  const paths = mentionedPaths(document)
  const names = plan.files.filter(n => paths.has(n) && !writable.includes(n))
  const current = sourceView(root, names, 3072)
  if (!current) return
  const baseline = new Map<string,string>(JSON.parse(plan.view))
  return current === sourceView('', names, 3072, baseline) ? current : undefined
}

// Only a host-scoped literal may be new. Never infer a directory, revive a
// deleted tracked file, or use a failed Git query as proof of absence.
function canCreate(cwd:string, name:string, index:string[], tracked:Set<string>) {
  if (!sourcePath(name) || tracked.has(name.toLowerCase()) ||
      /(?:^|\/)(?:node_modules|vendor|dist|target|__pycache__)\//i.test(name) ||
      name.split('/').some(p=>/^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)/i.test(p))) return false
  const parent=path.posix.dirname(name)
  if (parent!=='.' && (!index.some(row=>row.slice(row.indexOf('\t')+1).startsWith(parent+'/')) ||
      !fs.lstatSync(file(cwd,parent)).isDirectory())) return false
  if (fs.lstatSync(file(cwd,name),{throwIfNoEntry:false}) ||
      fs.readdirSync(parent==='.'?cwd:file(cwd,parent)).some(p=>p.toLowerCase()===path.posix.basename(name).toLowerCase())) return false
  try {
    git(cwd,'check-ignore','--quiet','--no-index','--',name)
    return false
  } catch (e) {
    const error=e as {status?:number;stderr?:Buffer;stdout?:Buffer}
    return error.status===1 && !error.stderr?.length && !error.stdout?.length
  }
}

// In a nested tree select a bounded set from the tracked index.
// A path match influences context, never write scope. A large project with
// no unambiguous file references falls back to interactive discovery.
function mappedView(cwd: string, document: string | null, hints: string, merged: boolean, scope?:readonly string[], allowNew=false, prior?: VerifiedBase) {
  const index = git(cwd, 'ls-files', '-v', '--stage', '-z', '--', '.',
    ':(top,exclude,icase,literal)' + meta).split('\0').filter(Boolean)
  if (index.length > 50000) return
  const links = plainLinks(cwd, index, git)
  if (links && ((document && links.has(document)) || scope?.some(links.has))) return
  const tracked = new Set<string>()
  const names: string[] = []
  const counts = new Map<string,number>()
  const status = git(cwd,'status','--porcelain=v1','-z','--untracked-files=all').split('\0').filter(Boolean)
  if (prior && (merged || !scope?.length || !prior.check(cwd,status))) return
  const withheld = new Set(prior ? status.map(s=>s.slice(3)).filter(n=>!scope!.includes(n)) : [])
  for (const entry of index) {
    const name = entry.match(/^H (?:100644|100755|120000|160000) [0-9a-f]+ 0\t(.+)$/)?.[1]
    if (!name || tracked.has(name.toLowerCase())) return
    tracked.add(name.toLowerCase())
    if (links?.has(name) || withheld.has(name)) continue
    if (name !== document && sourcePath(name) && !/(?:^|\/)(?:node_modules|vendor|dist|target)\//i.test(name)) {
      names.push(name)
      const key = path.posix.basename(name)
      counts.set(key,(counts.get(key) ?? 0) + 1)
    }
  }
  if (prior) for (const line of status) {
    const name = line.slice(3)
    if (!line.startsWith('?? ')) continue
    if (tracked.has(name.toLowerCase())) return
    tracked.add(name.toLowerCase())
    if (scope!.includes(name)) names.push(name)
  }
  const paths = mentionedPaths(hints)
  let newFile:string|undefined
  if (document===null) {
    if (!scope?.length) return
    const missing=scope.filter(n=>!names.includes(n))
    if (missing.length) {
      if (!allowNew || merged || missing.length!==1 || !paths.has(missing[0]) ||
          !canCreate(cwd,missing[0],index,tracked)) return
      newFile=missing[0]
    }
  } else if (!names.length || !tracked.has(document.toLowerCase())) return
  // A board-only handoff has no extra document grant. Even in a tiny tree
  // attach only the scoped files and exact tracked references from the goal.
  const mentioned = document === null ?
    [...new Set([...(scope ?? []), ...names.filter(n=>paths.has(n))])] : names.filter(n => {
    const base = path.posix.basename(n)
    return paths.has(n) || (counts.get(base) === 1 && paths.has(base))
  })
  const limit = merged ? 24576 : 8192
  let files = !prior && document !== null && names.length <= 12 ? names : mentioned
  function opening(wide=false) {
    if (!newFile) return wide ? sourceBundle(cwd,files,true) : sourceView(cwd,files,limit)
    // The empty string exists only in the opening packet. Do not create a
    // stub in the project, the seed, or any tree used to issue evidence.
    const present=files.filter(n=>n!==newFile)
    const data=present.length ? sourceBundle(cwd,present,wide) : '[]'
    if (!data) return
    const rows=new Map<string,string>(JSON.parse(data))
    rows.set(newFile,'')
    return wide ? sourceBundle('',files,true,rows) : sourceView('',files,limit,rows)
  }
  let view = opening()
  if (!view && files !== mentioned) {
    files = mentioned
    view = sourceView(cwd,files,limit)
  }
  let full:string|undefined
  if (scope?.length && (!view || scope.some(n=>!files.includes(n)))) {
    if (merged || (!prior && status.length) || scope.some(n=>n!==newFile && !names.includes(n))) return
    // Explicit host paths plus the same unambiguous read-only references.
    // Never derive write scope or a version fingerprint from a snippet.
    files=[...new Set([...scope,...mentioned])]
    full=opening(true)
    if (!full) return
    view=sourceOpening(JSON.parse(full),hints)
  }
  if (!view || (!prior && status.some(line => !merged || !line.startsWith(' M ') || !files.includes(line.slice(3))))) return
  const modes = files.map(name => name===newFile ? null : fs.lstatSync(file(cwd, name)).mode & 0o111)
  const version = JSON.stringify([git(cwd,'rev-parse','--verify','HEAD^{commit}'),hash(index.join('\0')),files,modes])
  return {view,version,files,status,guide:false, eligible:names.length,full,newFile}
}

// Pending deliveries are accepted only by the scoped map. Never attach
// extra dirty files, ignored sources, local settings or other documents.
export function planView(root: string, document: string | null, mapHints?: string, scope?:readonly string[], allowNew=false, prior?: VerifiedBase) {
  function read(cwd: string, merged = false) {
    if (mapHints !== undefined) return mappedView(cwd,document,mapHints,merged,scope,allowNew,prior)
    if (document === null || prior) return
    const names: string[] = []
    const bundles: ('.agents' | '.claude')[] = []
    let guide = false
    const dir = fs.opendirSync(cwd)
    try {
      for (let entry; (entry = dir.readSync());) {
        if (entry.name === '.git' || entry.name === document) continue
        if (entry.name === meta && entry.isDirectory()) continue
        if (entry.name === 'AGENTS.md' && entry.isFile()) {
          guide = true
          continue
        }
        if ((entry.name === '.agents' || entry.name === '.claude') && entry.isDirectory()) {
          bundles.push(entry.name)
          continue
        }
        if (!entry.isFile() || names.length >= 12) return
        names.push(entry.name)
      }
    } finally { dir.closeSync() }
    if (!names.length || guide !== (bundles.length > 0)) return
    const extra = guide ? bootstrap(cwd, bundles) : []
    if (!extra) return
    const status = git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all').split('\0').filter(Boolean)
    if (status.some(line => !merged || !line.startsWith(' M ') || !names.includes(line.slice(3)))) return
    const index = git(cwd, 'ls-files', '-v', '--stage', '-z', '--', '.',
      ':(top,exclude,icase,literal)' + meta).split('\0').filter(Boolean)
    const tracked = new Set(index.flatMap(line => line.match(/^H 100(?:644|755) [0-9a-f]+ 0\t(.+)$/)?.[1] ?? []))
    if (index.length !== tracked.size || tracked.size !== names.length + 1 + extra.length ||
        !extra.every(([n]) => tracked.has(n)) ||
        !tracked.has(document) || !names.every(n => tracked.has(n))) return
    const view = sourceView(cwd, names.sort(), merged ? 12288 : 4096)
    if (!view) return
    const modes = names.map(name => fs.lstatSync(file(cwd, name)).mode & 0o111)
    const version = JSON.stringify([git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}'), index, names, modes, extra])
    return { view, version, files: names, status, guide, eligible:names.length, full:undefined, newFile:undefined }
  }
  let initial
  try { initial = read(root) } catch { return }
  if (!initial) return
  const { version, view, files, full, newFile } = initial
  return {
    view, files, windowed:!!full, newFile, previous:prior?.current,
    // Only a closed board handoff with no extra references can start from
    // memory. It carries no directory, candidate evidence or write handles.
    authorOpening:()=>document===null && !newFile && !prior && scope?.length===files.length &&
      scope.every(n=>files.includes(n)) ? new Map<string,string>(JSON.parse(full??view)) : undefined,
    singleChain:()=>!!(full && scope && !newFile && mapHints && singleCallChain(scope,JSON.parse(full),mapHints)),
    literalExamples:()=>full && mapHints ? literalExamples(JSON.parse(full),mapHints,view) : '',
    note: prior ? '未提交改动与已验收交付一致，仅本轮授权有效。'+(newFile ? '本轮授权新建 '+newFile+'。' : '') :
      newFile ? '已授权新建 '+newFile+'，原工作区没有此文件。其余选中源码均已跟踪。' : mapHints !== undefined
      ? '仅列出已跟踪源码中 ' + files.length + '/' + initial.eligible + ' 个符合筛选条件的文件。不含配置、项目指引及忽略项，仍须遵循项目指引，缺失处自行补查。'
      : initial.guide ? '已核对原装 AGENTS.md 和配套技能，与本机包一致，下文所有清单均排除这些文件。仍须遵循适用的项目指引，按需查阅。' : '',
    check() {
      const now = read(root)
      if (now?.version !== version || now.view !== view || now.full!==full) throw Error('规划时的 Git 版本或源文件已变更，请重新规划')
    },
    // A fresh comparison from the actual assembled worktree, never writer
    // reports. Only ordinary, tracked edits can be represented without loss.
    candidate(cwd: string) {
      if (full || newFile || prior) return // Require actual post-merge reads, never evidence from the previous delivery.
      try {
        const now = read(cwd, true)
        if (now?.version !== version) return
        const original = new Map<string, string>(JSON.parse(view))
        const changed: [string, string, string][] = []
        const unchanged: [string, string][] = []
        for (const [name, body] of JSON.parse(now.view) as [string, string][]) {
          const before = original.get(name)!
          if (before !== body) changed.push([name, before, body])
          else unchanged.push([name, body])
        }
        // Mode-only changes, hidden changes and Git filters require
        // interactive inspection. Never silently omit any of them.
        if (changed.length !== now.status.length || changed.some(([n]) => !now.status.includes(' M ' + n))) return
        const data = JSON.stringify({ changed, unchanged })
        if (Buffer.byteLength(data) > (mapHints !== undefined ? 24576 : 12288)) return
        return data
      } catch { return }
    },
  }
}

function outside(base: string, target: string) {
  const rel = path.relative(base, target)
  if (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..')
    throw Error('隔离目录不能位于原工作区或 Git 元数据内')
}

function destination(root: string, dest: string) {
  const absolute = path.resolve(dest)
  const drive = path.parse(absolute).root
  const rel = path.relative(drive, absolute)
  if (process.platform === 'win32' && rel.split(path.sep).some((p) => /[. ]$|:/.test(p)))
    throw Error('隔离目录路径无效')
  file(drive, rel)
  if (fs.existsSync(absolute)) throw Error('隔离目录必须尚不存在')
  // Resolve the nearest existing directory too, including Windows short names.
  let parent = path.dirname(absolute)
  while (!fs.existsSync(parent)) {
    if (path.dirname(parent) === parent) throw Error('隔离目录所在磁盘不可用')
    parent = path.dirname(parent)
  }
  const resolved = path.join(fs.realpathSync.native(parent), path.relative(parent, absolute))
  outside(root, resolved)
  for (const row of git(root, 'worktree', 'list', '--porcelain', '-z').split('\0')) {
    if (row.startsWith('worktree ')) outside(row.slice(9), resolved)
  }
  return resolved
}

function files(root: string) {
  const names = new Set<string>()
  // The explicit tag keeps untracked filenames distinct from staged metadata.
  // Read both sets with one index load, including mode checks for tracked paths.
  const rows = git(root, 'ls-files', '-v', '--stage', '--others', '--exclude-standard',
    '-z', '--', '.', ':(top,exclude,icase,literal)' + runtimeDir).split('\0')
  const links = plainLinks(root, rows, git)
  for (const row of rows) {
    if (!row) continue
    const entry = row.slice(2)
    if (row.startsWith('? ')) {
      if (entry.endsWith('/')) throw Error('隔离工作区不支持嵌套仓库 ' + entry)
      names.add(entry)
      continue
    }
    if (!/^[0-7]{6} [a-f0-9]+ [0-3]\t/.test(entry)) throw Error('无法识别 Git 索引记录')
    const name = entry.slice(entry.indexOf('\t') + 1)
    if (entry.startsWith('160000 ') && !links?.placeholder(name)) throw Error('隔离工作区不支持子模块 ' + name)
    names.add(name)
  }
  return { names, links }
}

export function checkRetainedLinks(root: string, fingerprint?: string) {
  const rows = git(root, 'ls-files', '-v', '--stage', '-z').split('\0')
  if (plainLinks(root, rows, git)?.fingerprint !== fingerprint) throw Error('候选链接记录已变化')
}

// The child index describes HEAD. Even staged edits in the parent are plain
// working files here, so changes can be compared to a fresh copy of the same base.
export async function checkout(root: string, dest: string, copying?:(count:number)=>void) {
  if (process.platform === 'win32' && [root, dest].some((p) => path.resolve(p).startsWith('\\\\')))
    throw Error('隔离工作区仅支持本机路径')
  const source = fs.realpathSync.native(root)
  const [top, common, gitDir, format, head] = git(
    source,
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
    '--absolute-git-dir',
    '--show-object-format',
    '--verify',
    'HEAD^{commit}',
  )
    .trimEnd()
    .split(/\r?\n/)
  if (path.relative(source, fs.realpathSync.native(top))) throw Error('需要 Git 工作区根目录')
  const target = destination(source, dest)
  outside(fs.realpathSync.native(common), target)
  outside(fs.realpathSync.native(gitDir), target)
  const { names, links } = files(source)
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  fs.mkdirSync(target, { mode: 0o700 })
  git(target, 'init', '--quiet', '--template=', '--initial-branch=swarm', '--object-format=' + format)
  // The same path can cross MAX_PATH in candidate-1 but not worker-0.
  // Keep all Git readers consistent, including snapshot and repair scans.
  if (process.platform === 'win32') git(target, 'config', '--local', 'core.longpaths', 'true')
  if (links?.hasTextLinks) git(target, 'config', '--local', 'core.symlinks', 'false')
  copying?.(names.size)
  // Explicit file transport creates an independent pack. No shared objects,
  // remote, branch registration, checkout filters, or ref updates in the parent.
  const fetch = execute('git', [
    ...gitOptions,
    'fetch',
    '--quiet',
    '--depth=1',
    '--no-tags',
    '--no-auto-maintenance',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    pathToFileURL(source).href,
    'HEAD',
  ], isolatedGit(target))
  // Fetch writes only the private object database. Copy working bytes in
  // parallel, without checkout filters, shared links or a second index.
  // Drain every in-flight copy and Git before either cleanup or reset.
  const seen = new Set<string>()
  const made = new Set([target])
  const pending = names.values()
  let failed = false
  async function copy() {
    while (!failed) {
      const next = pending.next()
      if (next.done) return
      const name = next.value
      if (/[:\\]/.test(name) || name.split('/').some((part) => !part || /[. ]$|^git~\d+$/i.test(part)))
        throw Error('隔离工作区不支持路径 ' + name)
      const from = file(source, name)
      const stat = fs.lstatSync(from, { throwIfNoEntry: false })
      const placeholder = links?.placeholder(name)
      if (placeholder) {
        if (!stat?.isDirectory()) throw Error('子模块占位目录已变化')
      } else {
        if (!stat || stat.isDirectory()) continue
        if (!stat.isFile()) throw Error('隔离工作区仅支持普通文件 ' + name)
      }
      const key = name.toLowerCase()
      if (seen.has(key)) throw Error('隔离工作区路径大小写冲突 ' + name)
      seen.add(key)
      const to = file(target, name)
      const dir = path.dirname(to)
      if (!made.has(dir)) {
        fs.mkdirSync(dir, { recursive: true })
        made.add(dir)
      }
      const text = links?.content(name)
      if (placeholder) fs.mkdirSync(to, { mode: 0o700 })
      else if (text) fs.writeFileSync(to, text, { flag: 'wx' })
      else await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
    }
  }
  const tasks = [fetch, ...Array.from({length:Math.min(names.size,4)},copy)]
  try {
    await Promise.all(tasks)
  } catch (error) {
    failed = true
    await Promise.allSettled(tasks)
    throw error
  }
  git(target, 'reset', '--mixed', '--no-refresh', head)
  links?.check(source, true)
  links?.check(target, true)
  return links
}
