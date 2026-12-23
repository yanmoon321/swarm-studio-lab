import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { file, hash, save, records, type Repo } from './workspace.js'
import { body } from './docs.js'
import {
  decode,
  encode,
  index,
  moduleId,
  snapshotEdit,
  type Catalog,
  type Module,
  type Edit,
} from './catalog.js'
const legacy = records.legacyIndex
const oldHeader =
  '# 模块索引\n\n普通任务与 Comet 共用此索引。三级标题首词为稳定模块名。代码支持项目相对文件或目录。仅登记重要入口，符号名由主会话核对。测试、依据和笔记按需提供。\n\n> ### example 示例模块\n> - 代码：`src/example`\n> - 入口：`导出` `src/example/export.ts#download`\n> - 测试：`tests/example`\n> - 依据：`docs/comet/specs/example/spec.md`\n> - 笔记：`docs/ai-notes/example.md`\n\n使用 `agent-workflow index set` 单独维护入口。已验证且难从源码恢复的约束再用 `agent-workflow notes set` 更新原条目，保留依据和适用范围。'
const fields = (s: string) => Array.from(s.matchAll(/\x60([^\x60\n]+)\x60/g), (v) => v[1])
// One input adapter for previously installed projects. Never render a second live index.
function importMarkdown(source: string) {
  const [intro, ...blocks] = source.split(/^### /m)
  if (
    /^(?:\x60\x60\x60|~~~)/m.test(source) ||
    (!blocks.length && source.trim() && !intro.startsWith('# 模块索引'))
  )
    throw Error('未识别旧索引，请核对 ' + legacy)
  const c: Catalog = { version: 1, modules: {} }
  const archives: Edit[] = []
  const seen = new Set<string>()
  const introText = intro.replace(/\r\n/g, '\n').trim()
  const description = introText.startsWith(oldHeader)
    ? introText.slice(oldHeader.length).trim()
    : introText.replace(/^# 模块索引(?:\n|$)/, '').trim()
  if (description) c.description = description
  for (const block of blocks) {
    const [heading, ...lines] = block.split(/\r?\n/)
    const id = moduleId(heading.split(/\s+/)[0])
    if (seen.has(id.toLowerCase())) throw Error('重复模块 ' + id)
    seen.add(id.toLowerCase())
    const name = heading.slice(id.length).trim()
    const m: Module = { sources: [], ...(name ? { name } : {}) }
    const custom: string[] = []
    let retired = false
    for (const row of lines) {
      if (row === '- 状态：已停用') {
        retired = true
        continue
      }
      const match = /^- (代码|测试|依据|笔记|入口)：(.*)$/.exec(row)
      if (!match) {
        custom.push(row)
        continue
      }
      const values = fields(match[2])
      if (!/^(?:\s*\x60[^\x60]+\x60)+\s*$/.test(match[2])) throw Error('请先核对自定义索引 ' + id)
      const key = match[1]
      if (key === '入口') {
        const [label, target] = values
        m.entries ??= {}
        if (values.length !== 2 || Object.hasOwn(m.entries, label) || label === '__proto__')
          throw Error('旧入口重复或无效 ' + id)
        m.entries[label] = { target }
      } else if (key === '笔记') {
        if (m.note || values.length !== 1) throw Error('旧笔记引用重复 ' + id)
        m.note = values[0]
      } else {
        const k = key === '代码' ? 'sources' : key === '测试' ? 'tests' : 'refs'
        if (m[k]?.length) throw Error('旧索引字段重复 ' + id)
        m[k] = values.map((p) => p.replace(/\/$/, ''))
      }
    }
    if (custom.join('').trim()) m.description = custom.join('\n').trim()
    if (retired) archives.push(snapshotEdit(id, m))
    else c.modules[id] = m
  }
  return { catalog: decode(encode(c)), archives }
}
export function readCatalog(r: Repo, writing = false) {
  const src = file(r.root, index)
  const old = fs.existsSync(file(r.root, legacy))
  if (fs.existsSync(src)) {
    if (old) throw Error('新旧索引同时存在，请先运行 update 核对迁移')
    const before = body(r, index)
    return { before, catalog: decode(before) }
  }
  if (old) {
    if (writing) throw Error('请先运行 agent-workflow update 迁移旧模块索引')
    return { before: '', catalog: importMarkdown(body(r, legacy)).catalog }
  }
  return { before: '', catalog: { version: 1, modules: {} } as Catalog }
}
export function migrateIndex(r: Repo) {
  const src = file(r.root, legacy)
  if (!fs.existsSync(src)) return
  const source = body(r, legacy),
    raw = fs.readFileSync(src, 'utf8')
  if (raw.replace(/^\uFEFF/, '') !== source) throw Error('旧索引已变化')
  const { catalog, archives } = importMarkdown(source)
  const backup = 'backups/AI-NOTES-' + hash(raw).slice(0, 20) + '.md.bak'
  const plan = [...archives, { name: index, after: encode(catalog) }]
  for (const { name, after } of plan) {
    if (fs.existsSync(file(r.root, name)) && body(r, name) !== after)
      throw Error('索引迁移冲突，保留原件 ' + name)
  }
  const ignored = spawnSync('git', ['check-ignore', '--', ...plan.map((e) => e.name)], {
    cwd: r.root,
    windowsHide: true,
  })
  if (ignored.status !== 1) throw Error('新索引被忽略或无法确认 Git 可见性，保留旧索引。请核对 ' + index)
  const dst = file(r.state, backup)
  if (fs.existsSync(dst) && fs.readFileSync(dst, 'utf8') !== raw) throw Error('旧索引备份冲突')
  if (!fs.existsSync(dst)) save(dst, raw)
  for (const { name, after } of plan) {
    const f = file(r.root, name)
    if (!fs.existsSync(f)) save(f, after)
    if (body(r, name) !== after) throw Error('未完成迁移，请核对 ' + name)
  }
  if (fs.readFileSync(src, 'utf8') !== raw || fs.readFileSync(dst, 'utf8') !== raw)
    throw Error('原件变化，未移除旧索引')
  fs.unlinkSync(src)
  console.log('模块索引已迁移至 ' + index + '，原件保存在 ' + dst)
}
