import { visit } from 'jsonc-parser'
import { z } from 'zod'
import fs from 'node:fs'
import { body } from './docs.js'
import { file, hash, records, type Repo } from './workspace.js'

// A stable reference is opt-in. It is never inferred from a mutable title or a path.
const featureId = /^@([\p{L}\p{N}_-]+)\.([\p{L}\p{N}_-]+)$/u
export function featureRef(value: string) {
  const match = featureId.exec(value)
  return match ? { module: match[1], key: match[2] } : undefined
}
export const index = records.catalog
export const logDir = records.history
export const noteDir = records.notes
export const noteDirs = [noteDir, ...records.legacyNotes]
const past = records.retired
export type Edit = { name: string; before: string; after: string }
export const folded = (s: string) => s.normalize('NFKC').trim().toLowerCase()
export function moduleId(id: string) {
  if (
    !/^[\p{L}\p{N}_-]{1,48}$/u.test(id) ||
    id.startsWith('-') ||
    /^(?:__proto__|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/i.test(id)
  )
    throw Error('请用简短模块名')
  return id
}
export const label = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[^\x00-\x1f\x60=]+$/u)
  .refine((s) => s === s.trim())
const validPath = (p: string) =>
  !/[\\:\x00-\x1f\x60*?"<>|#]/.test(p) && !p.split('/').some((v) => !v || /^([.]|[.][.]|[.]git)$/i.test(v))
const relative = z.string().refine(validPath, '索引路径越界')
const target = z.string().refine((s) => {
  const [p, anchor, ...rest] = s.split('#')
  return !rest.length && validPath(p) && (anchor === undefined || /^[\p{L}\p{N}_.$:-]+$/u.test(anchor))
}, '入口用 文件 或 文件#符号')
const entry = z.strictObject({ name: label.optional(), target })
const fieldMap = z.strictObject({
  name: label.optional(),
  sources: z.array(relative).min(1),
  entries: z.record(label, entry).optional(),
  tests: z.array(relative).optional(),
  refs: z.array(relative).optional(),
  note: relative.optional(),
  description: z.string().optional(),
})
const schema = z.strictObject({
  version: z.literal(1),
  modules: z.record(z.string(), fieldMap),
  description: z.string().optional(),
})
export type Catalog = z.infer<typeof schema>
export type Module = z.infer<typeof fieldMap>
export type Entry = Module & { id: string }
export const entries = (m: Module) =>
  Object.entries(m.entries ?? {}).map(([key, e]) => ({ key, name: e.name ?? key, target: e.target }))
export const modules = (c: Catalog): Entry[] => Object.entries(c.modules).map(([id, m]) => ({ id, ...m }))
export const heading = (m: Entry) => m.id + (m.name ? ' ' + m.name : '')
export const targets = (m: Module) => [
  ...m.sources,
  ...(m.tests ?? []),
  ...(m.refs ?? []),
  ...entries(m).map((e) => e.target.split('#')[0]),
]
export const matches = (m: Module, p: string) =>
  [...targets(m), m.note].some((f) => f && (p === f || p.startsWith(f + '/')))
export function validateEntries(m: Module) {
  const keys = new Map<string, string>()
  for (const { key, name, target } of entries(m)) {
    for (const value of [key, name]) {
      const k = folded(value)
      if ((keys.has(k) && keys.get(k) !== key) || ['__proto__', 'constructor', 'prototype'].includes(k))
        throw Error('重复或不安全的功能标识 ' + value)
      keys.set(k, key)
    }
    const p = target.split('#')[0]
    if (!m.sources.some((f) => f === p || p.startsWith(f + '/')))
      throw Error('入口不属于模块代码范围 ' + name)
  }
}

// JSON.parse accepts duplicate keys. Inspect object members before accepting the decoded value.
function rejectDuplicates(s: string) {
  const stack: Set<string>[] = []
  visit(
    s,
    {
      onObjectBegin() {
        stack.push(new Set())
      },
      onObjectEnd() {
        stack.pop()
      },
      onObjectProperty(key) {
        const keys = stack.at(-1)!
        if (key === '__proto__' || keys.has(key)) throw Error('模块索引重复键 ' + key)
        keys.add(key)
      },
      onError() {
        throw Error('模块索引格式无效')
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  )
}
function checked(data: unknown): Catalog {
  const parsed = schema.safeParse(data)
  if (!parsed.success)
    throw Error(
      '模块索引格式无效 ' +
        parsed.error.issues
          .slice(0, 2)
          .map((i) => i.path.join('.') + ' ' + i.message)
          .join('、'),
    )
  const names = new Map<string, string>()
  for (const [id, m] of Object.entries(parsed.data.modules)) {
    moduleId(id)
    for (const name of [id, m.name].filter((v): v is string => !!v)) {
      const k = folded(name)
      if (names.has(k) && names.get(k) !== id) throw Error('模块名称或标识重复 ' + name)
      names.set(k, id)
    }
    validateEntries(m)
  }
  return parsed.data
}
export function decode(s: string) {
  const data = JSON.parse(s)
  rejectDuplicates(s)
  return checked(data)
}
export function encode(c: Catalog, original = '') {
  // Keep each module on its own line for small diffs, even in large catalogs.
  const { modules, ...header } = checked(c)
  const nl = original.includes('\r\n') ? '\r\n' : '\n'
  const rows = Object.entries(modules).map(([id, m]) => '  ' + JSON.stringify(id) + ': ' + JSON.stringify(m))
  const value = [JSON.stringify(header).slice(0, -1) + ',"modules":{', rows.join(',' + nl), '}}', ''].join(nl)
  if (Buffer.byteLength(value) > 2_000_000) throw Error('模块索引过大，请先整理')
  return value
}
export function snapshotEdit(id: string, m: Module): Edit {
  const after = encode({ version: 1, modules: { [id]: m } })
  return { name: past + '/' + id + '-' + hash(after).slice(0, 20) + '.json', before: '', after }
}
export function archived(r: Repo, id?: string): Entry[] {
  const dir = file(r.root, past)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.json') && (!id || n.slice(0, -26) === id))
    .flatMap((n) => modules(decode(body(r, past + '/' + n))))
}
