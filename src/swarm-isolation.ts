import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { project, type Projection } from './swarm-projection.js'
import { checkout, checkRetainedLinks } from './swarm-checkout.js'
import { sourceBundle } from './swarm-work.js'
import { publish } from './swarm-publish.js'
import { covers } from './ownership.js'
import { file, git, hash, save, type Repo } from './workspace.js'
import { captureWorker, snapshot } from './runtime.js'
import type { Job } from './jobs.js'
import type { Entry } from '../web/protocol.js'

function digest(root: string, name: string) {
  const p = file(root, name)
  const st = fs.lstatSync(p, { throwIfNoEntry: false })
  if (!st) return '-'
  if (!st.isFile() || st.nlink !== 1) throw Error('只支持独立普通文件 ' + name)
  return fileDigest(p, st.mode)
}
function fileHash(mode: number) {
  return createHash('sha256')
    .update(String(mode & 0o111))
    .update('\0')
}
function fileDigest(p: string, mode: number) {
  const hash = fileHash(mode)
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const chunk = Buffer.allocUnsafe(128 * 1024)
    let size = 0
    while ((size = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, size))
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

// Match the original working bytes (including pre-existing edits) and the
// assembled bytes to the very same two digests committed by publicationDigest.
// A snippet, a Git diff or an author's report cannot establish these ranges.
function comparedSources(root:string, names:string[], expected:ReadonlyMap<string,string>) {
  const data=sourceBundle(root,names,true)
  if (!data) return
  return (JSON.parse(data) as [string,string][]).map(([name,text])=>{
    const bytes=Buffer.from(text)
    const st=fs.lstatSync(file(root,name))
    if (!st.isFile() || st.nlink!==1 || fileHash(st.mode).update(bytes).digest('hex')!==expected.get(name))
      throw Error('逐字节核对的源码与发布摘要不一致')
    return bytes
  })
}

function unchangedEdges(file:string, before:Buffer, after:Buffer) {
  let prefixBytes=0, prefixLines=0, suffixBytes=0
  const limit=Math.min(before.length,after.length)
  while (prefixBytes<limit && before[prefixBytes]===after[prefixBytes]) {
    if (before[prefixBytes++]===10) prefixLines++
  }
  while (suffixBytes<limit-prefixBytes &&
      before[before.length-1-suffixBytes]===after[after.length-1-suffixBytes]) suffixBytes++
  return {file,prefixBytes,prefixLines,suffixBytes}
}

// Each private index starts at the same HEAD. A user may already have both
// staged and unstaged changes; compare actual files against the initial copy.
function overlay(root: string, head: string, revision: string, index: string, names: string) {
  if (
    index ||
    revision.trim().replaceAll('\\', '/').replace('\r\n', '\n') !==
      head + '\n' + path.join(root, '.git').replaceAll('\\', '/')
  )
    throw Error('独立工作区提交、索引或 Git 目录已变化')
  return new Map([...new Set(names.split('\0').filter(Boolean))].map((n) => [n, digest(root, n)]))
}
const revisionArgs = ['rev-parse', 'HEAD', '--absolute-git-dir']
const indexArgs = ['diff', '--cached', '--raw', '-z']
const fileArgs = ['ls-files', '--modified', '--deleted', '--others', '--exclude-standard', '-z']
const run = promisify(execFile)

// One read at a time per private repository. Drain all readers before cleanup,
// even if an earlier member failed. Only the caller writes the candidate.
async function inspect(root: string, head: string) {
  const read = async (args: string[]) => {
    const {stdout,stderr} = await run('git', ['-C', root, ...args], {
      env: {...process.env, LC_ALL:'C'},
      windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    })
    // ls-files can report a failed lstat and still exit 0 with a partial list.
    if (/^(?:error|fatal):/m.test(stderr)) throw Error('Git 未能完整检查隔离工作区')
    return stdout
  }
  return overlay(root, head, await read(revisionArgs), await read(indexArgs), await read(fileArgs))
}
function delta(a: Map<string, string>, b: Map<string, string>) {
  return [...new Set([...a.keys(), ...b.keys()])].filter((n) => a.get(n) !== b.get(n))
}
function signature(root: string) {
  const [oid, ref, extra] = git(root, 'rev-parse', '--revs-only', 'HEAD', '--symbolic-full-name', 'HEAD')
    .split(/\r?\n/)
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || !ref || extra !== undefined)
    throw Error('无法确认工作区 HEAD 和分支')
  return oid + ':' + ref
}

// Traverse the checked seed once per cohort. Each target owns independent
// regular files, index, objects and refs. FICLONE falls back to copying bytes.
function* copies(seed: string, destinations: string[]) {
  for (const dest of destinations) fs.mkdirSync(dest, { mode: 0o700 })
  function* copy(dir: string, targets: string[]): Generator<[string,string]> {
    for (const name of fs.readdirSync(dir)) {
      const source = path.join(dir, name)
      const st = fs.lstatSync(source)
      if (st.isSymbolicLink()) throw Error('基线目录包含符号链接')
      if (st.isDirectory()) {
        const children = targets.map(target => path.join(target, name))
        for (const child of children) fs.mkdirSync(child, { mode: st.mode & 0o777 })
        yield* copy(source, children)
      } else {
        if (!st.isFile() || st.nlink !== 1) throw Error('基线只支持独立普通文件')
        for (const target of targets) yield [source,path.join(target,name)]
      }
    }
  }
  if (!fs.lstatSync(seed).isDirectory()) throw Error('隔离基线已移动')
  yield* copy(seed, destinations)
}
const exclusiveClone = fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE
function duplicate(seed: string, destinations: string[]) {
  for (const [from,to] of copies(seed,destinations)) fs.copyFileSync(from,to,exclusiveClone)
}

// The author still needs the entire tree for draft integration checks.
// Bound both pending paths and open copies. On failure drain before cleanup.
async function duplicateWorker(seed:string, dest:string) {
  const pending=copies(seed,[dest])
  let stopped=false
  async function consume() {
    try {
      while (!stopped) {
        const next=pending.next()
        if (next.done) return
        const [from,to]=next.value
        await fs.promises.copyFile(from,to,exclusiveClone)
      }
    } catch (error) {
      stopped=true
      throw error
    }
  }
  const done=await Promise.allSettled(Array.from({length:4},consume))
  for (const task of done) if (task.status==='rejected') throw task.reason
}

// A rejected reader must never leave its sibling using a discarded tree.
async function together<A,B>(first:Promise<A>,second:Promise<B>) {
  const [a,b]=await Promise.allSettled([first,second])
  if (a.status==='rejected') throw a.reason
  if (b.status==='rejected') throw b.reason
  return [a.value,b.value] as const
}
function treeId(root: string) {
  const st = fs.lstatSync(root, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('独立工作区已移动')
  return [st.dev, st.ino, st.birthtimeNs].join(':')
}

// A waiting verifier can see this tree before the merge. Pin the whole
// namespace (even ignored files and empty directories) and the private Git
// control files before trusting Git in it. inspect() checks worktree content;
// object packs need only identity and version checks, never a second full read.
function reviewStamp(root: string) {
  const hash = createHash('sha256')
  function visit(p: string, name: string) {
    const st = fs.lstatSync(p, { bigint: true })
    if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1n)))
      throw Error('预备验收工作区包含链接或特殊文件')
    hash.update(name).update('\0')
      .update([st.dev, st.ino, st.birthtimeNs, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':')).update('\0')
    if (st.isDirectory()) {
      for (const child of fs.readdirSync(p).sort())
        visit(path.join(p, child), name ? name + '/' + child : child)
    } else if (name.startsWith('.git/') && !name.startsWith('.git/objects/')) {
      hash.update(fileDigest(p, Number(st.mode)))
    }
  }
  visit(root, '')
  return hash.digest('hex')
}

export async function isolate(r: Repo, batch: string, writers: Map<string, Job>, initial: string,
  projection?: Projection, restricted=false, opening?:(worker:string)=>void) {
  if (!writers.size) throw Error('缺少开发成员')
  if (
    [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    ].some((k) => process.env[k])
  )
    throw Error('请先清除定向到其他仓库的 Git 环境变量')
  const state = file(r.state, 'swarm/' + batch)
  const base = file(state, 'private')
  fs.mkdirSync(base, { mode: 0o700 })
  const stamp = treeId(base)
  let branch: string
  let head: string
  const locations = new Map<string, string>()
  let candidate = ''
  let prepared: string | undefined
  let turn = 0
  let submitted = ''
  const targets = new Map<string, string>()
  const owners = new Map<string, string>()
  let links: Awaited<ReturnType<typeof checkout>>
  let accepted = new Map<string, string>()
  const allocation = () => JSON.stringify([...writers].map(([name, j]) =>
    [name, j.id, j.task, j.baseline, j.owns, j.directories]))
  const assigned = allocation()
  function authorize(name: string, n: string) {
    const job = writers.get(name)
    if (!job || !covers(job, n) || links?.has(n) || /^(?:\.agent-workflow|\.codex|\.agents|\.claude)(?:\/|$)/i.test(n))
      throw Error('@' + name + ' 修改了未分配的文件 ' + n)
  }
  function checkFiles(root: string, job: Job) {
    // Empty and ignored directories do not appear in Git's change listing.
    for (const p of job.owns ?? []) {
      if (job.directories?.includes(p)) continue
      if (fs.lstatSync(file(root, p), { throwIfNoEntry: false })?.isDirectory())
        throw Error('未分配的目录不能替代负责文件 ' + p)
    }
  }
  function checkRoot() {
    if (treeId(file(state, 'private')) !== stamp) throw Error('独立目录已被替换')
  }
  function current(expected?: string) {
    checkRoot()
    links?.check(r.root)
    const revision = signature(r.root)
    if ((expected && revision !== expected) || snapshot(r) !== initial) throw Error('原工作区已变化，停止写回')
    return revision
  }
  // Only outside the synchronous publication lock. Use the same complete
  // staged and working-byte digests while independent private reads run.
  function checkOriginal() {
    checkRoot()
    links?.check(r.root)
    if (signature(r.root)!==branch) throw Error('原工作区已变化，停止写回')
    return captureWorker(r).then(observed=>{
      if (observed.full!==initial) throw Error('原工作区已变化，停止写回')
    })
  }
  function clear() {
    checkRoot()
    fs.rmSync(base, { recursive: true, force: false, maxRetries: 4, retryDelay: 100 })
  }
  // Even when a solo author needs a full checkout for integration checks,
  // the sealed seed still becomes C1. No third tree is needed.
  const solo = restricted && !projection && writers.size===1
  const reuseSeed = solo || !!projection
  const seed = file(base, reuseSeed ? 'candidate-1' : 'initial')
  let scan: ReturnType<typeof project> | undefined
  let unmerged: string | undefined
  let baseline: Map<string, string>
  try {
    branch = current()
    head = branch.split(':')[0]
    links = await checkout(r.root, seed, count=>{
      if (restricted && writers.size===1 && count>=5000) opening?.(file(base,'worker-0'))
    })
    const reserved = links?.has
    if (reserved && ([...writers.values()].some(job => job.owns?.some(reserved)) ||
        projection?.files.some(reserved) || (projection?.document && reserved(projection.document))))
      throw Error('符号链接记录不能作为开发或投影文件')
    for (const name of writers.keys()) {
      const dest = file(base, 'worker-' + locations.size)
      locations.set(name, dest)
    }
    if (solo) {
      const [original] = await together(inspect(seed,head),duplicateWorker(seed,file(base,'worker-0')))
      baseline = original
    } else baseline = await inspect(seed,head)
    if (projection) {
      if ([...writers.values()].some(job => !job.owns?.length || job.directories?.length ||
          job.owns.some(p => !projection.files.includes(p)))) throw Error('作者文件不在投影范围')
      scan = project(seed, [...locations.values()], projection, digest, treeId)
    } else if (!solo) duplicate(seed, [...locations.values()])
    if (reuseSeed) unmerged = reviewStamp(seed)
    current(branch)
  } catch (e) {
    clear()
    throw e
  }

  function prepareReview(): string {
    if (turn || prepared) throw Error('预备验收工作区仅可在首轮准备一次')
    current(branch)
    const dest = file(base, 'candidate-1')
    if (!reuseSeed) duplicate(seed, [dest])
    prepared = unmerged ?? reviewStamp(dest)
    return dest
  }

  async function assemble(): Promise<string[] | undefined> {
    candidate = ''
    // Invalidate the previous round on disk before any fallible merge work.
    // Recovery also checks the daemon's turn, even if this write itself failed.
    // The public "turn" field identifies a completely materialized snapshot.
    // Older readers may only check that field, without inspecting the tombstone.
    save(file(state, 'candidate.json'), JSON.stringify({ batch, assemblingTurn: ++turn, assembling: true }))
    const dest = file(base, 'candidate-' + turn)
    const preview = turn === 1 ? prepared ?? unmerged : undefined
    prepared = undefined
    unmerged = undefined
    if (!preview) current(branch)
    if (reuseSeed && turn > 1) {
      // Keep the failed candidate intact. Reconstruct from the same pinned
      // original, never from a previous turn's (possibly reverted) writes.
      const rebuilt = await checkout(r.root, dest)
      if (rebuilt?.fingerprint !== links?.fingerprint) throw Error('返工前链接记录已变化')
      current(branch)
    }
    const roots = scan ? [dest] : [solo ? dest : seed, ...locations.values()]
    function checkPreview() {
      if (treeId(file(state, 'private')) !== stamp || reviewStamp(dest) !== preview)
        throw Error('预备验收工作区已变化')
    }
    if (preview) {
      checkPreview()
      if (!reuseSeed) roots.push(dest)
    }
    for (const dir of roots) links?.check(dir, true)
    // Check the preview before invoking Git in it. No member writes are
    // admitted until the source, preview and every member have been checked.
    const [,scans] = await together(preview ? checkOriginal() : Promise.resolve(),
      Promise.allSettled(roots.map((root) => inspect(root, head))))
    const [originals, ...members] = scans.map((scan) => {
      if (scan.status === 'rejected') throw scan.reason
      return scan.value
    })
    if (delta(baseline, originals).length) throw Error('隔离基线已修改')
    if (preview) {
      // A change while Git was scanning must not become the submitted state.
      checkPreview()
      if (!reuseSeed && delta(baseline, members.pop()!).length) throw Error('预备验收工作区与基线不符')
    } else if (!reuseSeed) duplicate(seed, [dest])
    if (scan) for (const src of locations.values()) members.push(scan(src, baseline))
    targets.clear()
    owners.clear()
    if (allocation() !== assigned) throw Error('开发分工已变化')
    const merged = new Map<string, string>()
    for (const [i, [name, src]] of [...locations].entries()) {
      const job = writers.get(name)!
      const after = members[i]
      const changed = delta(baseline, after)
      for (const n of changed) {
        authorize(name, n)
        if (targets.has(n)) throw Error('重复修改 ' + n)
        const original = digest(dest, n)
        if (original !== digest(r.root, n)) throw Error('源文件已变更或被忽略 ' + n)
        targets.set(n, original)
        owners.set(n, name)
        const value = digest(src, n)
        if (after.has(n) && after.get(n) !== value) throw Error('合并期间成员文件已变化 ' + n)
        merged.set(n, value)
      }
      checkFiles(src, job)
      if (changed.length) publish(dest, src, changed, () => {})
    }
    // Both candidates overlay the same checked seed. Compare *all* delivered
    // digests in both directions: a deletion or a return to the seed also
    // changes the result. A failed assembly must never become the reference.
    const changes = submitted ? delta(accepted, merged) : undefined
    // All candidate writes have finished. Both trees must still pass their
    // complete, independent checks before publishing even the manifest.
    const [,observed] = await together(checkOriginal(),captureWorker({ ...r, root:dest }))
    checkRoot()
    links?.check(dest)
    const next = observed.full
    // A failed run can be inspected again without executing any write in the original.
    save(file(state, 'candidate.json'), JSON.stringify({ batch, turn, head, submitted: next, tree: treeId(dest),
      linkIndex: links?.fingerprint }))
    submitted = next
    accepted = merged
    candidate = dest
    return changes
  }
  function publicationDigest() {
    if (!candidate) throw Error('尚未生成待验收工作区')
    if (allocation() !== assigned) throw Error('开发分工已变化')
    return hash(JSON.stringify({
      batch, branch, initial, submitted, turn, assigned,
      changes: [...targets].map(([path, original]) => [owners.get(path), path, original, accepted.get(path)]),
    }))
  }
  // A source selection can never prove which other paths changed. Compare a
  // fresh full Git view of this exact candidate to the seed and the private
  // write set. Do not disclose unrelated, ignored or rejected path names.
  async function publicationScope(root: string, observed: string, compare?:readonly string[]) {
    const publication = publicationDigest()
    if (root !== candidate || submitted !== observed) throw Error('验收范围与当前候选不符')
    const tree = treeId(root)
    const after = await inspect(root, head)
    links?.check(root, true)
    const names = delta(baseline, after).sort()
    if (candidate !== root || treeId(root) !== tree || publication !== publicationDigest() ||
        submitted !== observed || names.length !== targets.size ||
        names.some(name => !targets.has(name) || digest(root,name) !== accepted.get(name)))
      throw Error('候选完整变更清单与写回范围不符')
    const audit={turn,publication,names}
    if (!compare || !names.length || names.some(n=>!compare.includes(n))) return audit
    // A creation has no original bytes. Never label it unchanged, or let it
    // suppress the verified edges of the other files in the same candidate.
    const existing=names.filter(n=>targets.get(n)!=='-')
    if (!existing.length) return audit
    const original=comparedSources(r.root,existing,targets)
    const merged=comparedSources(root,existing,accepted)
    if (!original || !merged) return audit
    return {...audit,unchanged:existing.map((n,i)=>unchangedEdges(n,original[i],merged[i]))}
  }
  function apply() {
    publicationDigest()
    function unchanged() {
      current(branch)
      links?.check(r.root, true)
      links?.check(candidate, true)
      if (
        signature(candidate).split(':')[0] !== head ||
        snapshot({ ...r, root: candidate }) !== submitted
      )
        throw Error('合并结果在验收期间已变化')
      for (const job of writers.values()) {
        checkFiles(candidate, job)
        checkFiles(r.root, job)
      }
      for (const [n, original] of targets) {
        authorize(owners.get(n)!, n)
        if (digest(r.root, n) !== original || digest(candidate, n) !== accepted.get(n))
          throw Error('待写回文件已变化 ' + n)
      }
    }
    if (!targets.size) {
      unchanged()
      return () => {}
    }
    // publish checks the complete snapshot after reading the plan and before
    // its first write, then compares each file again as it is installed.
    const rollback = publish(r.root, candidate, [...targets.keys()], unchanged)
    try {
      for (const [n, value] of accepted)
        if (digest(r.root, n) !== value) throw Error('写回后内容不一致 ' + n)
    } catch (e) {
      rollback()
      throw e
    }
    return rollback
  }
  return {
    prepareReview,
    assemble,
    publicationDigest,
    publicationScope,
    apply,
    clear,
    root(name: string) {
      if (name === 'verifier' && !candidate) throw Error('缺少待验收版本')
      return name === 'verifier' ? candidate : (locations.get(name) ?? r.root)
    },
  }
}

// Retrying a failed isolated build must inspect the actual merged files, not
// the original checkout which never received those changes.
export function retained(r: Repo, previous: string, expectedTurn?: number) {
  const state = file(r.state, 'swarm/' + previous)
  const meta = file(state, 'candidate.json')
  if (!fs.existsSync(meta) || !fs.existsSync(file(state, 'private'))) return
  const { batch, turn, head, submitted, tree, assembling, linkIndex } = JSON.parse(fs.readFileSync(meta, 'utf8'))
  if (assembling) return
  if (!Number.isSafeInteger(turn) || turn < 1) throw Error('候选版本编号无效')
  if ((batch !== undefined && batch !== previous) || (expectedTurn !== undefined && expectedTurn !== turn))
    throw Error('保留的候选版本与原验收轮次不符')
  const root = file(state, 'private/candidate-' + turn)
  if (!fs.existsSync(root)) return
  if ((tree !== undefined && tree !== treeId(root)) ||
      git(root, 'rev-parse', 'HEAD') !== head || snapshot({ ...r, root }) !== submitted)
    throw Error('保留的验收版本已变化')
  checkRetainedLinks(root, linkIndex)
  return root
}

// The daemon persists Active before the adapter even starts assembly. A
// failed second merge therefore cannot fall back to a self-consistent C1.
export function reviewTurn(source: Entry[]) {
  if (source.at(-1)?.type !== 'failed') return
  const early = source.some(e => e.type === 'work' && e.name === 'verifier' &&
    e.kind === 'review' && e.detail === '并行准备验收')
  if (!early && !source.some(e => e.type === 'receipt')) return
  const count = source.filter(e => e.type === 'active' && e.name === 'verifier').length
  if (early && !count) throw Error('缺少原始候选验收轮次')
  return count || undefined
}

export function recoverRoot(r: Repo, previous: string, turn?: number) {
  if (turn === undefined) return
  const root = retained(r, previous, turn)
  if (!root) throw Error('缺少原始合并候选，不能在原工作区重验')
  return root
}
