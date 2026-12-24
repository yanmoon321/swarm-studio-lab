import fs from 'node:fs'
import { file, git, type Repo } from './workspace.js'
import { index, encode, modules, targets, logDir, noteDir, type Edit } from './catalog.js'
import { readCatalog } from './catalog-migration.js'
import { remap } from './module-index.js'

type Delta = { removed: Map<string, string[]>; added: Map<string, string> }
function delta(r: Repo, ...range: string[]): Delta {
  const diff = git(r.root, 'diff', '--raw', '-z', '--no-abbrev', '--no-renames', ...range, '--').split('\0')
  const removed = new Map<string, string[]>(),
    added = new Map<string, string>()
  for (let i = 0; i < diff.length - 1; i += 2) {
    const [mode, to, oid, blob, status] = diff[i].split(' ')
    const name = diff[i + 1]
    if (status === 'D' && mode.startsWith(':100')) removed.set(oid, [...(removed.get(oid) ?? []), name])
    if (status === 'A' && to.startsWith('100')) added.set(name, blob)
  }
  return { removed, added }
}
function pair(r: Repo, diff: Delta, budget: { bytes: number; files: number }) {
  const result = new Map<string, string>()
  if (!diff.removed.size) return result
  const files = [...diff.added.keys()].filter(
    (f) => f && f !== index && ![logDir, noteDir, '.agent-workflow'].some((p) => f.startsWith(p + '/')),
  )
  budget.files -= files.length
  if (budget.files < 0 || files.join(' ').length > 20000 || !files.length) return result
  const hashes = new Map<string, string[]>()
  const candidates: string[] = []
  for (const f of files) {
    const st = fs.lstatSync(file(r.root, f), { throwIfNoEntry: false })
    if (!st?.isFile()) return result
    budget.bytes -= st.size
    if (budget.bytes < 0) return result
    if (st.size) candidates.push(f)
  }
  if (!candidates.length) return result
  const ids = git(r.root, 'hash-object', '--no-filters', '--', ...candidates).split(/\r?\n/)
  for (const [i, id] of ids.entries()) {
    const f = candidates[i],
      blob = diff.added.get(f)
    if (blob && !/^0+$/.test(blob) && blob !== id) return result
    hashes.set(id, [...(hashes.get(id) ?? []), f])
  }
  for (const [id, from] of diff.removed) {
    const to = hashes.get(id)
    if (from.length === 1 && to?.length === 1 && !/[\x60#\r\n]/.test(to[0])) result.set(from[0], to[0])
  }
  return result
}

// Compare the deletion with its own parent. Index commits have no relation to source versions.
function locate(r: Repo, missing: Set<string>) {
  const found = new Map<string, string>(),
    budget = { files: 128, bytes: 16 * 1024 * 1024 }
  const live = delta(r, 'HEAD')
  const deleted = new Set([...live.removed.values()].flat())
  if (deleted.size) {
    for (const f of git(r.root, 'ls-files', '--others', '--exclude-standard', '-z').split('\0'))
      live.added.set(f, '')
    const stagedChanges = new Set(
      git(
        r.root,
        'diff',
        '--cached',
        '--no-renames',
        '--diff-filter=MT',
        '--name-only',
        '-z',
        'HEAD',
        '--',
      ).split('\0'),
    )
    for (const [src, to] of pair(r, live, budget))
      if (missing.has(src) && !stagedChanges.has(src)) found.set(src, to)
  }
  const cache = new Map<string, Map<string, string>>()
  let probes = 0
  for (const p of missing) {
    if (deleted.has(p) || probes++ >= 8) continue
    const line = git(
      r.root,
      '--literal-pathspecs',
      'log',
      '-1',
      '--no-renames',
      '--diff-filter=D',
      '--format=%H %P',
      'HEAD',
      '--',
      p,
    )
    const [commit, parent, ...others] = line.split(' ')
    if (!parent || others.length) continue
    if (!cache.has(commit)) cache.set(commit, pair(r, delta(r, parent, commit), budget))
    const dest = cache.get(commit)!.get(p)
    if (dest) found.set(p, dest)
  }
  if (budget.files < 0 || budget.bytes < 0) return new Map<string, string>()
  const destinations = [...found.values()]
  for (const [src, dest] of found)
    if (destinations.indexOf(dest) !== destinations.lastIndexOf(dest)) found.delete(src)
  return found
}
export function syncIndex(r: Repo): Edit {
  const { before, catalog } = readCatalog(r, true)
  const all = modules(catalog)
  const missing = new Set(all.flatMap(targets).filter((p) => !fs.existsSync(file(r.root, p))))
  if (!missing.size) return { name: index, before, after: before }
  let found: Map<string, string>
  try {
    found = locate(r, missing)
  } catch {
    console.warn('索引待核对，无法确认 Git 历史或候选文件，保留原路径。')
    return { name: index, before, after: before }
  }
  for (const m of Object.values(catalog.modules)) remap(m, found)
  const pending = [...missing].filter((p) => !found.has(p))
  if (pending.length)
    console.warn('索引待核对，未推断迁移 ' + pending.slice(0, 4).join('、') + '。请用 index set 或 retire。')
  return { name: index, before, after: found.size ? encode(catalog, before) : before }
}
