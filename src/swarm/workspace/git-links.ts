import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { file, hash } from '../../workspace.js'

type Git = (root: string, ...args: string[]) => string
const textLink = (row: string) => row[0] !== '?' && row.startsWith('120000 ', 2)
const gitlink = (row: string) => row[0] !== '?' && row.startsWith('160000 ', 2)
const moduleError = () => Error('隔离工作区只支持已提交且未初始化的空子模块')
const refused = () => Error('隔离工作区不支持此符号链接或链接记录已变化')

// With core.symlinks=false Git leaves a blob of path text in the working
// tree. Never dereference that text or turn it back into a filesystem link.
function read(root: string, name: string) {
  const source = file(root, name)
  const before = fs.lstatSync(source, { bigint: true, throwIfNoEntry: false })
  if (!before?.isFile() || before.nlink !== 1n || !before.size || before.size > 4096n) throw refused()
  const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const current = fs.fstatSync(fd, { bigint: true })
    if (!current.isFile() || current.nlink !== 1n || current.dev !== before.dev || current.ino !== before.ino ||
        current.size !== before.size) throw refused()
    const data = Buffer.alloc(Number(current.size) + 1)
    if (fs.readSync(fd, data) !== data.length - 1) throw refused()
    const after = fs.lstatSync(file(root, name), { bigint: true })
    if (!after.isFile() || after.nlink !== 1n || after.dev !== before.dev || after.ino !== before.ino ||
        after.size !== before.size || after.ctimeNs !== before.ctimeNs) throw refused()
    return data.subarray(0, -1)
  } finally {
    fs.closeSync(fd)
  }
}

// Git omits the contents of a submodule from its parent index. Accept
// only an empty placeholder, never a checkout, hidden file or junction.
function checkEmpty(root: string, name: string) {
  const dir = file(root, name)
  const before = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false })
  if (!before?.isDirectory() || before.isSymbolicLink()) throw moduleError()
  const handle = fs.opendirSync(dir)
  try {
    if (handle.readSync()) throw moduleError()
  } finally {
    handle.closeSync()
  }
  const after = fs.lstatSync(file(root, name), { bigint: true })
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino ||
      after.ctimeNs !== before.ctimeNs) throw moduleError()
}

function records(index: readonly string[]) {
  const rows = index.filter(row => textLink(row) || gitlink(row))
  if (rows.some(gitlink)) {
    const config = index.find(row => /^H 100644 [a-f0-9]+ 0\t\.gitmodules$/.test(row))
    if (!config) throw moduleError()
    rows.push(config)
  }
  return rows
}

// Both the scoped source map and the full checkout supply tagged, staged
// Git rows. Ordinary repositories need no additional Git calls.
export function plainLinks(root: string, index: readonly string[], git: Git) {
  const rows = records(index)
  if (!rows.length) return
  const hasTextLinks = rows.some(textLink)
  function policy(dir: string) {
    if (hasTextLinks && git(dir, 'config', '--bool', '--default', 'true', '--get', 'core.symlinks').trim() !== 'false')
      throw refused()
  }
  policy(root)
  const tree = new Map<string, string>()
  for (const entry of git(root, 'ls-tree', '-rzt', 'HEAD').split('\0')) {
    const tab = entry.indexOf('\t')
    if (tab > 0) tree.set(entry.slice(tab + 1), entry.slice(0, tab))
  }
  const bytes = new Map<string, Buffer>()
  const reserved = new Set<string>()
  const empty = new Set<string>()
  for (const row of rows) {
    const match = /^H (120000|160000|100644) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t(.+)$/.exec(row)
    if (!match) throw refused()
    const [, mode, oid, name] = match
    const type = mode === '160000' ? ' commit ' : ' blob '
    if (tree.get(name) !== mode + type + oid || reserved.has(name.toLowerCase()) ||
        /[:\\]/.test(name) || name.split('/').some(p => !p || p === '..' || p === '.' || /[. ]$/.test(p)))
      throw refused()
    reserved.add(name.toLowerCase())
    if (mode === '160000') {
      checkEmpty(root, name)
      empty.add(name)
      continue
    }
    const data = read(root, name)
    const digest = createHash(oid.length === 40 ? 'sha1' : 'sha256')
      .update('blob ' + data.length + '\0').update(data).digest('hex')
    if (digest !== oid) throw refused()
    bytes.set(name, data)
    // The submodule manifest is immutable input, never a source of URLs to fetch.
    if (mode === '100644') continue
    const target = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    if (/^\/|[:\\\r\n\0]/.test(target)) throw refused()
    // Only consult Git metadata. The target is never opened via the alias.
    const normalized = path.posix.join(path.posix.dirname(name), target)
    if (!/^(?:100(?:644|755) blob|040000 tree) /.test(tree.get(normalized) ?? '')) throw refused()
  }
  function checkPlaceholders(dir: string) {
    for (const name of empty) checkEmpty(dir, name)
  }
  const fingerprint = hash(JSON.stringify(rows))
  return {
    fingerprint, hasTextLinks,
    placeholder: (name: string) => empty.has(name),
    has(name: string) {
      const key = name.replaceAll('\\', '/').toLowerCase()
      if (reserved.has(key)) return true
      for (let i = key.indexOf('/'); i >= 0; i = key.indexOf('/', i + 1))
        if (reserved.has(key.slice(0, i))) return true
      return false
    },
    content: (name: string) => bytes.get(name),
    checkPlaceholders,
    check(dir: string, withIndex = false) {
      checkPlaceholders(dir)
      if (withIndex) {
        policy(dir)
        const current = records(git(dir, 'ls-files', '-v', '--stage', '-z').split('\0'))
        if (hash(JSON.stringify(current)) !== fingerprint) throw refused()
      }
      for (const [name, expected] of bytes)
        if (!read(dir, name).equals(expected)) throw refused()
    },
  }
}
