import fs from 'node:fs'
import path from 'node:path'
import { file, git, type Repo } from './workspace.js'
import {
  archived,
  encode,
  entries,
  folded,
  index,
  label,
  matches,
  moduleId,
  noteDir,
  noteDirs,
  snapshotEdit,
  targets,
  type Entry,
  type Module,
  type Edit,
} from './catalog.js'
import { readCatalog } from './catalog-migration.js'

export function affected(r: Repo, all: Entry[]) {
  const changes = git(
    r.root,
    '-c',
    'core.quotePath=false',
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
    '--no-renames',
  )
    .split('\0')
    .filter(Boolean)
    .map((s) => s.slice(3))
  return all.filter((m) => changes.some((p) => matches(m, p)))
}
export function checkPaths(r: Repo, paths: string[]) {
  for (const p of paths) if (!fs.existsSync(file(r.root, p))) throw Error('找不到索引路径 ' + p)
}
export function codePath(r: Repo, p: string) {
  if (!p?.trim() || /[\x60*?<>|:#\x00-\x1f]/.test(p) || p.split(/[\\/]/).includes('..'))
    throw Error('请列出实际代码路径')
  return path.relative(r.root, file(r.root, p)).split(path.sep).join('/')
}

export function lookup(r: Repo, id: string) {
  moduleId(id)
  const { before, catalog } = readCatalog(r, true)
  const canonical = noteDir + '/' + id + '.md'
  const found = Object.keys(catalog.modules).find(
    (k) => folded(k) === folded(id) || catalog.modules[k].note?.toLowerCase() === canonical.toLowerCase(),
  )
  if (found && found !== id) throw Error('已有同名或自定义索引，请核对原文再合并')
  const existing = found ? catalog.modules[found] : undefined
  const name = noteDirs.map((dir) => dir + '/' + id + '.md').find((n) => existing?.note === n) ?? canonical
  return { existing, name, before, catalog }
}

function updateEntry(r: Repo, m: Module, op: string, raw: string, src?: string) {
  const [key, display, ...rest] = raw.split('=')
  if (
    !label.safeParse(key).success ||
    rest.length ||
    ['__proto__', 'constructor', 'prototype'].includes(folded(key))
  )
    throw Error('需要唯一功能名')
  const all = entries(m)
  const current = all.find((e) => e.key === key) ?? all.find((e) => e.name === key)
  const id = current?.key ?? key
  if (op === '--drop') {
    if (display !== undefined) throw Error('请使用已有功能键')
    if (m.entries) delete m.entries[id]
    if (!Object.keys(m.entries ?? {}).length) delete m.entries
    return id
  }
  const [p, symbol, ...extra] = (src ?? '').split('#')
  if (extra.length) throw Error('入口用 文件 或 文件#符号')
  const f = codePath(r, p)
  if (!fs.statSync(file(r.root, f)).isFile()) throw Error('入口需要文件')
  const name = display ?? current?.name ?? key
  if (display !== undefined && current && current.key !== key) throw Error('功能名称已被其他标识使用')
  m.entries ??= {}
  m.entries[id] = { ...(name === id ? {} : { name }), target: f + (symbol === undefined ? '' : '#' + symbol) }
  return id
}

export function changeIndex(
  r: Repo,
  id: string,
  args: string[],
  note?: string,
  lookupResult = lookup(r, id),
): Edit {
  const { existing, catalog, before } = lookupResult
  if (!note && !args.length) throw Error('请提供模块路径或入口')
  const past = !existing ? archived(r, id) : []
  if (past.length && note) throw Error('模块已停用，请先用 index set 指定完整路径')
  const m: Module = existing ? { ...existing } : { sources: [] }
  if (note) m.note = note
  if (!existing && past.length) {
    const prior = past.find((v) => noteDirs.some((dir) => v.note === dir + '/' + id + '.md'))
    if (prior?.note && fs.existsSync(file(r.root, prior.note))) m.note = prior.note
  }
  const seen = new Set<string>()
  const patch: { sources: string[]; tests?: string[]; refs?: string[] } = { sources: [] }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--name') {
      m.name = label.parse(args[++i])
    } else if (arg === '--test' || arg === '--ref') {
      const k = arg === '--test' ? 'tests' : 'refs'
      const item = args[++i]
      if (item === '-') {
        if (patch[k]) throw Error('不能同时清除并设置路径')
        patch[k] = []
      } else {
        if (patch[k]?.length === 0) throw Error('不能同时清除并设置路径')
        const f = codePath(r, item)
        if (k === 'refs' && !/\.md$/i.test(f)) throw Error('依据应指向项目 Markdown 文档')
        ;(patch[k] ??= []).push(f)
      }
    } else if (arg === '--entry' || arg === '--drop') {
      const key = updateEntry(r, m, arg, args[++i] ?? '', arg === '--entry' ? args[++i] : undefined)
      if (seen.has(key)) throw Error('需要唯一功能名')
      seen.add(key)
    } else if (arg.startsWith('--')) throw Error('未知索引参数 ' + arg)
    else patch.sources.push(codePath(r, arg))
  }
  if (patch.sources.length) m.sources = [...new Set(patch.sources)]
  if (!m.sources.length) throw Error('新模块需要代码路径')
  for (const k of ['tests', 'refs'] as const) {
    if (patch[k]?.length) m[k] = [...new Set(patch[k])]
    else if (patch[k]) delete m[k]
  }
  catalog.modules[id] = m
  const after = encode(catalog, before)
  checkPaths(r, targets(m))
  return { name: index, before, after }
}
export function retireIndex(r: Repo, id: string): Edit[] {
  const { existing, catalog, before } = lookup(r, id)
  if (!existing) {
    if (archived(r, id).length) return []
    throw Error('找不到模块 ' + id)
  }
  delete catalog.modules[id]
  const archive = snapshotEdit(id, existing)
  return [archive, { name: index, before, after: encode(catalog, before) }]
}
export function remap(m: Module, found: Map<string, string>) {
  for (const k of ['sources', 'tests', 'refs'] as const) {
    const ps = m[k]
    if (ps) m[k] = [...new Set(ps.map((p) => found.get(p) ?? p))]
  }
  for (const entry of Object.values(m.entries ?? {})) {
    const p = entry.target.split('#')[0],
      dest = found.get(p)
    if (dest) entry.target = dest + entry.target.slice(p.length)
  }
}
