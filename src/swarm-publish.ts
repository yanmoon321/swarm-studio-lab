import fs, { type BigIntStats } from 'node:fs'
import path from 'node:path'

type Image = { data: Buffer; stat: BigIntStats }
type Undo = () => void
const stat = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
const sameFile = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
const sameVersion = (a: BigIntStats, b: BigIntStats, moved = false) =>
  sameFile(a, b) &&
  a.size === b.size &&
  a.mode === b.mode &&
  a.mtimeNs === b.mtimeNs &&
  (moved || a.ctimeNs === b.ctimeNs) &&
  b.nlink === 1n

function read(file: string): Image | undefined {
  const initial = stat(file)
  if (!initial) return
  if (!initial.isFile() || initial.nlink !== 1n) throw Error('仅可写回无链接的普通文件 ' + file)
  if (
    process.platform === 'win32' &&
    path.basename(file).toLowerCase() !== path.basename(fs.realpathSync.native(file)).toLowerCase()
  )
    throw Error('写回文件使用了别名 ' + file)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const verify = () => {
      if (!sameVersion(initial, fs.fstatSync(fd, { bigint: true })))
        throw Error('读取期间文件变化 ' + file)
    }
    verify()
    const data = fs.readFileSync(fd)
    verify()
    return { data, stat: initial }
  } finally {
    fs.closeSync(fd)
  }
}

function unchanged(file: string, expected: Image | undefined, moved = false) {
  const current = read(file)
  if (
    current &&
    expected &&
    sameVersion(expected.stat, current.stat, moved) &&
    current.data.equals(expected.data)
  )
    return current
  if (current || expected) throw Error('文件已变化，保留现场 ' + file)
  return undefined
}

// Pin each existing parent by identity, including the checkout itself. Never
// follow a junction or recreate a directory that disappeared after preflight.
function tree(base: string) {
  const root = path.resolve(base)
  const dirs = new Map<string, BigIntStats>()
  return function locate(name: string, undo?: Undo[]): string {
    const parts = name.split('/')
    const leaf = parts.pop()!
    let dir = root
    for (const part of ['', ...parts]) {
      dir = path.join(dir, part)
      const current = stat(dir)
      const prior = dirs.get(dir)
      if (prior && (!current || !sameFile(current, prior))) throw Error('写回目录已变化 ' + dir)
      if (current) {
        if (!current.isDirectory() || current.isSymbolicLink())
          throw Error('写回路径包含链接或非目录 ' + dir)
        if (process.platform === 'win32' && !prior && path.relative(dir, fs.realpathSync.native(dir)))
          throw Error('写回目录使用了别名 ' + dir)
        dirs.set(dir, current)
      } else if (dir === root) throw Error('工作区已移走 ' + dir)
      else if (undo) {
        const made = dir
        fs.mkdirSync(made)
        const created = stat(made)
        if (!created?.isDirectory()) throw Error('创建目录失败 ' + made)
        dirs.set(made, created)
        undo.push(() => {
          locate(path.relative(root, made).split(path.sep).join('/'))
          const now = stat(made)
          if (now?.isDirectory() && sameFile(created, now) && !fs.readdirSync(made).length)
            fs.rmdirSync(made)
        })
      }
    }
    return path.join(dir, leaf)
  }
}

// Prepare bytes privately on the destination volume. Moving the old file lets
// us inspect the exact object displaced. link publishes the complete new file
// only if the name is still free, unlike rename which overwrites a racing save.
function replace(
  locate: () => string,
  before: Image | undefined,
  next: Image | undefined,
  undo?: Undo[],
): Image | undefined {
  const target = locate()
  unchanged(target, before)
  const dir = fs.mkdtempSync(path.join(path.dirname(target), '.swarm-'))
  const owner = stat(dir)!
  const inspect = () => {
    locate()
    const current = stat(dir)
    if (!current?.isDirectory() || !sameFile(owner, current)) throw Error('暂存目录已变化 ' + dir)
  }
  const old = path.join(dir, 'old')
  const fresh = path.join(dir, 'new')
  let moved = false
  try {
    if (before) {
      // A volume without hard links cannot safely restore a displaced file.
      // Discover that before moving anything out of the checkout.
      fs.writeFileSync(fresh, '', { flag: 'wx' })
      fs.linkSync(fresh, old)
      fs.unlinkSync(old)
      fs.unlinkSync(fresh)
    }
    let ready: Image | undefined
    if (next) {
      const fd = fs.openSync(fresh, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, next.data)
        fs.fchmodSync(fd, Number(next.stat.mode & 0o777n))
      } finally {
        fs.closeSync(fd)
      }
      ready = read(fresh)
      if (!ready || !ready.data.equals(next.data)) throw Error('暂存内容不一致 ' + target)
    }
    inspect()
    unchanged(target, before)
    if (before) {
      fs.renameSync(target, old)
      moved = true
      inspect()
      unchanged(old, before, true)
    }
    if (ready) {
      fs.linkSync(fresh, locate())
      inspect()
      fs.unlinkSync(fresh)
    }
    const written = unchanged(locate(), ready, true)
    undo?.push(() => replace(locate, written, before))
    moved = false
    if (before) {
      unchanged(old, before, true)
      fs.unlinkSync(old)
    }
    return written
  } catch (error) {
    if (moved) {
      // If another editor claimed the name, never replace that file.
      try {
        inspect()
        fs.linkSync(old, target)
        fs.unlinkSync(old)
      } catch {
        throw Error('无法恢复 ' + target + '，原文件保留在 ' + old, { cause: error })
      }
    }
    throw error
  } finally {
    inspect()
    if (stat(fresh)) fs.unlinkSync(fresh)
    if (!stat(old)) fs.rmdirSync(dir)
  }
}

export function publish(root: string, candidate: string, paths: string[], check: () => void): Undo {
  const source = tree(candidate)
  const destination = tree(root)
  const plan = paths.map((name) => {
    if (
      /[:\\\r\n\0]/.test(name) ||
      name
        .split('/')
        .some(
          (s) =>
            !s ||
            s === '.' ||
            s === '..' ||
            s.toLowerCase() === '.git' ||
            (process.platform === 'win32' &&
              (/[ .]$|^git~\d+$/i.test(s) || /^(con|nul|prn|aux|com\d|lpt\d)(\.|$)/i.test(s))),
        )
    )
      throw Error('非法写回路径 ' + name)
    return { name, before: read(destination(name)), next: read(source(name)) }
  })
  const undo: Undo[] = []
  function rollback() {
    const errors: unknown[] = []
    while (undo.length) {
      try {
        undo.pop()!()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length) throw new AggregateError(errors, '写回回滚未完成 ' + errors.join('；'))
  }
  // No temporary files or new directories may influence the caller's snapshot.
  check()
  for (const { name, before, next } of plan) {
    unchanged(source(name), next)
    unchanged(destination(name), before)
  }
  try {
    const written = new Map<string, Image | undefined>()
    for (const { name, before, next } of plan) {
      if (!before && !next) continue
      if (next) destination(name, undo)
      written.set(
        name,
        replace(() => destination(name), before, next, undo),
      )
    }
    for (const { name, next } of plan) unchanged(source(name), next)
    for (const [name, image] of written) unchanged(destination(name), image)
    return rollback
  } catch (error) {
    try {
      rollback()
    } catch (conflict) {
      throw new AggregateError([error, conflict], String(error) + '；' + conflict)
    }
    throw error
  }
}
