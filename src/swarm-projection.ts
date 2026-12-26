import fs from 'node:fs'
import path from 'node:path'
import { file } from './workspace.js'
import { sourcePath } from './swarm-work.js'

// A restricted thread has no shell or Git. Give each author private copies
// only of the files the host tools can use. The original manifest and full
// integration checkout stay private to the coordinator.
// null denotes an immutable goal already on the board. It is never a path.
export type Projection = { files: readonly string[]; document: string | null; newFile?:string }

const maxSources = 12

// Integrated author checks need the real test tree. Never project their input.
export function authorProjection(access: Projection, writers: number, fullCheck: boolean) {
  if (!writers || fullCheck || (writers === 1 && access.files.length > maxSources)) return
  return access
}

export function project(seed: string, destinations: string[], access: Projection,
  digest: (root: string, name: string) => string, identity: (root: string) => string) {
  const { files, document, newFile } = access
  if (newFile!==undefined && (document!==null || destinations.length!==1 || !files.includes(newFile)))
    throw Error('新增文件只允许在单作者目标中投影')
  if (!files.length || files.length > maxSources || !files.every(sourcePath) ||
      (document !== null && (typeof document !== 'string' || !/^[\p{L}\p{N}_. /-]+\.md$/iu.test(document) ||
        document.split('/').some(x => !x || x.startsWith('.') || x.trim() !== x))))
    throw Error('作者投影缺少有效的需求与源码清单')
  const names = document === null ? [...files] : [...files, document]
  if (new Set(names.map(x => x.toLowerCase())).size !== names.length) throw Error('作者投影路径重复')
  const dirs = new Set<string>()
  const pinned = new Map<string,Map<string,string>>()
  for (const dest of destinations) {
    fs.mkdirSync(dest, {mode:0o700})
    pinned.set(dest,new Map([['',identity(dest)]]))
  }
  const original = new Map<string,string>()
  for (const name of names) {
    const value = digest(seed,name)
    if ((value==='-') !== (name===newFile)) throw Error('作者投影缺少源码或需求文件，或新增路径已存在')
    original.set(name,value)
    for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) dirs.add(dir)
    for (const dest of destinations) {
      const target = file(dest,name)
      fs.mkdirSync(path.dirname(target), {recursive:true,mode:0o700})
      if (name!==newFile) fs.copyFileSync(file(seed,name),target,fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
      if (digest(dest,name) !== value) throw Error('投影期间源文件已变化')
    }
  }
  for (const [dest,ids] of pinned)
    for (const dir of dirs) ids.set(dir,identity(file(dest,dir)))

  // Walk every entry including hidden and ignored names. Unlisted or deleted paths,
  // links and replaced directories cannot enter the sparse merge. The digest
  // includes executable bits. Identical files retain their original overlay
  // entries (including a user's pending edits).
  return (root: string, baseline: ReadonlyMap<string,string>) => {
    if (newFile && baseline.has(newFile)) throw Error('新增路径与基线冲突')
    const after = new Map(baseline)
    const remaining = new Set(names)
    const ids = pinned.get(root)
    function inspect(dir: string) {
      const parent = dir ? file(root,dir) : root
      if (identity(parent) !== ids?.get(dir)) throw Error('作者投影目录已变化')
      for (const part of fs.readdirSync(parent)) {
        const name = dir ? dir + '/' + part : part
        if (dirs.has(name)) { inspect(name); continue }
        if (!remaining.delete(name)) throw Error('作者投影出现未授权路径')
        const value = digest(root,name)
        if (value === '-') throw Error('作者投影缺少文件')
        if (value === original.get(name)) continue
        if (name === document) throw Error('共享需求发生变化')
        after.set(name,value)
      }
    }
    inspect('')
    if (remaining.size) throw Error('作者投影缺少文件')
    return after
  }
}
