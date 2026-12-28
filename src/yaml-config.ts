import { platformId } from './host-context.js'
import { checkYaml, jsonSchema, type Config } from './schema.js'
import fs from 'node:fs'
import path from 'node:path'
import { parseDocument, isMap, isScalar, stringify } from 'yaml'
import { file, projectYaml, projectJson, save, templates, text, type Repo } from './workspace.js'
import { firstDetected } from './providers.js'

type Dict = Record<string, any>
const mapping = (value: unknown): value is Dict =>
  !!value && typeof value === 'object' && !Array.isArray(value)
export function settingKey(key: string) {
  return key
    .replace(/^(defaults|roles\.[^.]+)\.(?:primary|executor)$/, '$1.platform')
    .replace(/^providers\.gpt\./, 'providers.codex.')
}
export const localYaml = (r: Repo) => file(r.state, 'local.yaml')
export const hasYaml = (r: Repo) => fs.existsSync(projectYaml(r.root))
const oldLocal = (r: Repo) => file(r.state, 'local.json')
export const templateYaml = () => path.join(templates, 'config.yaml')
function document(input: string) {
  const doc = parseDocument(input, { prettyErrors: true })
  if (doc.errors.length) throw Error(doc.errors[0].message)
  if (!isMap(doc.contents)) throw Error('配置应为 YAML 映射')
  return doc
}
// Rename only configuration keys, preserving comments, custom role names, scalar styles and CRLF.
function platformKeys(input: string) {
  if (!/\b(executor|primary)\b/.test(input)) return input
  const doc = document(input)
  const changes: [number, number][] = []
  const rename = (obj: unknown) => {
    if (!isMap(obj)) return
    for (const { key } of obj.items) {
      if (isScalar(key) && key.range && ['executor', 'primary'].includes(String(key.value)))
        changes.push([key.range[0], key.range[1]])
    }
  }
  rename(doc.get('defaults', true))
  const roles = doc.get('roles', true)
  if (isMap(roles))
    for (const { value } of roles.items) {
      if (!isMap(value)) continue
      rename(value)
      for (const k of ['model', 'effort']) rename(value.get(k, true))
    }
  for (const [from, to] of changes.sort((a, b) => b[0] - a[0]))
    input = input.slice(0, from) + 'platform' + input.slice(to)
  return input
    .replace(
      '# executor 为 null 时跟随默认执行器。fallback 留空继承默认，null 单独关闭。',
      '# platform 为 null 时跟随默认执行平台。fallback 留空继承默认，null 单独关闭。',
    )
    .replace(
      '# 自动发现可用的本机 CLI，也可以指定执行器 ID',
      '# 优先用主会话平台的本机 CLI，不可用时自动查找其他平台',
    )
    .replace('# 默认关闭备用。需要时填另一个执行器的 ID', '# 默认关闭备用。需要时填备用平台 ID')
    .replace(
      '# 仅用于可选执行器参数。无需在此登记已安装的 CLI。',
      '# 仅用于可选执行平台参数。无需在此登记已安装的 CLI。',
    )
    .replace(
      '# 仅覆盖本机偏好。模型和档位绑定设置时的执行器，切换工具时沿用新工具的默认值。',
      '# 仅覆盖本机偏好。模型和档位绑定设置时的执行平台，切换工具时沿用新工具的默认值。',
    )
}

export function upgradePlatformKeys(r: Repo) {
  for (const local of [false, true]) {
    const filename = local ? localYaml(r) : projectYaml(r.root)
    if (!fs.existsSync(filename)) continue
    const original = text(filename)
    let updated = platformKeys(original)
    if (local) {
      const schema = file(r.state, 'local.schema.json')
      if (!fs.existsSync(schema) || text(schema) !== jsonSchema(true)) save(schema, jsonSchema(true))
    } else {
      // Only migrate the previous generated line. Keep custom and local limits, including 60.
      updated = updated.replace(
        /^  timeoutMinutes: 60      # 单次执行的超时分钟数(?=\r?$)/m,
        '  timeoutMinutes: null    # 默认不限时。仅在需要限制单次执行时填写分钟数',
      )
    }
    if (updated === original) continue
    checkYaml(document(updated).toJS(), local)
    save(filename, updated)
  }
}
export function data(name: string): Dict {
  const input = text(name)
  const obj = /\.ya?ml$/i.test(name) ? document(platformKeys(input)).toJS() : JSON.parse(input)
  if (!mapping(obj)) throw Error('配置应为键值对象 ' + name)
  return obj
}
const checked = (k: string) => {
  if (!k || ['__proto__', 'prototype', 'constructor'].includes(k)) throw Error('无效的配置项 ' + k)
  return k
}
function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b)
}

// Edit just the affected scalar or mapping. Preserve unrelated bytes, comments, key order and line endings.
function patch(input: string, keys: string[], value: unknown) {
  const doc = document(input)
  const eol = input.includes('\r\n') ? '\r\n' : '\n'
  const node = doc.getIn(keys, true)
  const parent = doc.getIn(keys.slice(0, -1), true)
  if (isScalar(node) && node.range && value !== undefined && !mapping(value) && !Array.isArray(value)) {
    const [start, end] = node.range
    const scalar = doc.createNode(value)
    if (isScalar(scalar)) {
      scalar.type = node.type
      const replacement = stringify(scalar, { lineWidth: 0 }).trimEnd()
      const updated = input.slice(0, start) + replacement + input.slice(end)
      try {
        if (same(document(updated).getIn(keys), value)) return updated
      } catch {
        /* use a full document edit for multiline scalars */
      }
    }
  }
  if (!node && value !== undefined) {
    for (let n = keys.length - 1; n >= 0; n--) {
      const group = doc.getIn(keys.slice(0, n), true)
      if (!isMap(group)) continue
      if (group.flow || !group.range || !group.items.length || group.has(keys[n])) break
      const [start, , end] = group.range
      const indent = ' '.repeat(start - input.lastIndexOf('\n', start - 1) - 1)
      const entry = keys.slice(n).reduceRight<unknown>((v, k) => ({ [k]: v }), value)
      const block = stringify(entry, { lineWidth: 0 })
        .trimEnd()
        .split('\n')
        .map((line) => indent + line)
        .join(eol)
      const result =
        input.slice(0, end) + (input[end - 1] === '\n' ? '' : eol) + block + eol + input.slice(end)
      try {
        if (
          same(
            keys.reduce((obj, k) => obj?.[k], document(result).toJS()),
            value,
          )
        )
          return result
      } catch {
        /* fall back for complex mappings */
      }
      break
    }
  }
  if (value === undefined && isMap(parent) && !parent.flow && parent.items.length > 1) {
    const pair = parent.items.find((p) => isScalar(p.key) && p.key.value === keys.at(-1))
    if (pair && isScalar(pair.key) && pair.key.range && (isScalar(node) || isMap(node)) && node.range) {
      const start = input.lastIndexOf('\n', pair.key.range[0] - 1) + 1
      const end = isMap(node) && !node.flow ? node.range[1] : node.range[2]
      return input.slice(0, start) + input.slice(end)
    }
  }
  if (value === undefined) doc.deleteIn(keys)
  else doc.setIn(keys, value)
  return doc.toString({ lineWidth: 0 }).replace(/\r?\n/g, eol)
}
function changedYaml(input: string, before: Dict, after: Dict, prefix: string[] = []): string {
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const keys = prefix.concat(checked(k))
    if (same(before[k], after[k])) continue
    input =
      mapping(before[k]) && mapping(after[k])
        ? changedYaml(input, before[k], after[k], keys)
        : patch(input, keys, after[k])
  }
  return input
}
function render(source: string, after: Dict) {
  const obj = document(source).toJS()
  const updated = changedYaml(source, obj, after)
  const canonical = (v: any): any =>
    mapping(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canonical(v[k])]),
        )
      : Array.isArray(v)
        ? v.map(canonical)
        : v
  if (!same(canonical(document(updated).toJS()), canonical(after))) throw Error('配置回读不一致，保留原文件')
  return updated
}
export function saveProject(root: string, c: Config) {
  const dest = projectYaml(root)
  const source = text(fs.existsSync(dest) ? dest : templateYaml())
  checkYaml(c)
  save(dest, render(platformKeys(source), c))
}
export function localTree(flat: Dict) {
  const tree: Dict = {}
  for (const [key, value] of Object.entries(flat)) {
    if (key === 'integrations.context' || key === 'integrations.learning') continue
    const parts = key.split('.').map(checked)
    const group = parts[0] === 'roles' || parts[0] === 'providers'
    if (parts.length !== (group ? 3 : 2)) throw Error('无效的本机设置 ' + key)
    let item = tree
    for (const token of parts.slice(0, -1)) item = item[token] ??= {}
    item[parts.at(-1)!] = value
  }
  checkYaml(tree, true)
  return tree
}

export function saveLocal(r: Repo, flat: Dict) {
  const dest = localYaml(r)
  const tree = localTree(flat)
  const schema = file(r.state, 'local.schema.json')
  if (!fs.existsSync(schema) || text(schema) !== jsonSchema(true)) save(schema, jsonSchema(true))
  const source = fs.existsSync(dest)
    ? text(dest)
    : '# yaml-language-server: $schema=./local.schema.json\n# 仅覆盖本机偏好。模型和档位绑定设置时的执行平台，切换工具时沿用新工具的默认值。\n{}\n'
  save(
    dest,
    source.trimEnd().endsWith('\n{}')
      ? source.slice(0, source.lastIndexOf('{}')) + stringify(tree, { lineWidth: 0 })
      : render(platformKeys(source), tree),
  )
}
export function normalizeProject(r: Repo, input: Dict, legacy = false) {
  const c = structuredClone(input)
  c.providers ??= {}
  if (c.providers.gpt) {
    c.providers.codex ??= c.providers.gpt
    delete c.providers.gpt
  }
  const roles: Dict = c.roles ?? {}
  for (const entry of [c.defaults, ...Object.values(roles)]) {
    if (!entry) continue
    for (const key of ['executor', 'primary']) {
      if (!Object.hasOwn(entry, 'platform') && Object.hasOwn(entry, key)) entry.platform = entry[key]
      delete entry[key]
    }
    for (const key of ['platform', 'fallback'])
      if (typeof entry[key] === 'string') entry[key] = platformId(entry[key])
  }
  for (const [id, options] of Object.entries<Dict>(c.providers)) {
    for (const key of ['model', 'effort']) {
      if (!Object.hasOwn(options, key)) continue
      if (!legacy) throw Error('请在 roles.<角色>.' + key + ' 设置模型分工')
      if (options[key]) {
        const current = c.defaults?.platform === 'auto' ? firstDetected(r.state) : c.defaults?.platform
        for (const role of Object.values(roles)) {
          if ((role.platform ?? current) !== id || role[key]) continue
          // A legacy provider preference identifies its CLI. Preserve that binding when auto changes hosts.
          if (c.defaults?.platform === 'auto') role.platform ??= id
          role[key] = options[key]
        }
      }
      delete options[key]
    }
    if (!Object.keys(options).length) delete c.providers[id]
  }
  return c
}
export function readProject(r: Repo): Config {
  const yaml = hasYaml(r)
  if (!yaml && !fs.existsSync(projectJson(r.root)))
    throw Error('当前项目尚未接入，请先在项目目录运行 agent-workflow init --host <当前平台>')
  const config = normalizeProject(r, data(yaml ? projectYaml(r.root) : projectJson(r.root)), !yaml)
  if (yaml) checkYaml(config)
  config.defaults.timeoutMinutes ??= null
  return config as Config
}
export function readLocal(r: Repo): Dict {
  const yaml = fs.existsSync(localYaml(r))
  if (!yaml && !fs.existsSync(oldLocal(r))) return {}
  const obj = data(yaml ? localYaml(r) : oldLocal(r))
  if (yaml) checkYaml(obj, true)
  const flat: Dict = {}
  function flatten(item: Dict, parent = '') {
    for (const [k, v] of Object.entries(item)) {
      const key = settingKey(parent + checked(k))
      if (yaml && mapping(v) && !/^roles\.[^.]+\.(model|effort)$/.test(key)) flatten(v, key + '.')
      else if (mapping(v))
        flat[key] = { platform: platformId(v.platform ?? v.executor ?? v.provider), value: v.value }
      else flat[key] = /\.(platform|fallback)$/.test(key) && typeof v === 'string' ? platformId(v) : v
    }
  }
  flatten(obj)
  if (!yaml) {
    for (const key of Object.keys(flat)) {
      const match = /^providers\.([^.]+)\.(model|effort)$/.exec(key)
      if (!match) continue
      const id = match[1],
        field = match[2] as 'model' | 'effort'
      const c = readProject(r)
      const global = flat['defaults.platform'] ?? c.defaults.platform
      const active = global === 'auto' ? firstDetected(r.state) : global
      for (const [name, role] of Object.entries(c.roles)) {
        const target = 'roles.' + name + '.' + field
        if (
          (flat['roles.' + name + '.platform'] ?? role.platform ?? active) === id &&
          !role[field] &&
          flat[key]
        )
          flat[target] ??= { platform: id, value: flat[key] }
      }
      delete flat[key]
    }
  }
  return flat
}
