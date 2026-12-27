import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { file } from '../../workspace.js'

export function digest(root: string, name: string) {
  const p = file(root, name)
  const st = fs.lstatSync(p, { throwIfNoEntry: false })
  if (!st) return '-'
  if (!st.isFile() || st.nlink !== 1) throw Error('只支持独立普通文件 ' + name)
  return fileDigest(p, st.mode)
}
export function fileHash(mode: number) {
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

// Keep at most four copies in flight across all independent full trees.
// On failure drain every pending operation before cleanup.
export async function duplicateWorkers(seed:string, destinations:string[]) {
  const pending=copies(seed,destinations)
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

export function treeId(root: string) {
  const st = fs.lstatSync(root, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error('独立工作区已移动')
  return [st.dev, st.ino, st.birthtimeNs].join(':')
}

// A waiting verifier can see this tree before the merge. Pin the whole
// namespace (even ignored files and empty directories) and the private Git
// control files before trusting Git in it. inspect() checks worktree content;
// object packs need only identity and version checks, never a second full read.
export function reviewStamp(root: string) {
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
