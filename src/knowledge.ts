import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { workerId } from './actor.js'
import { body } from './docs.js'
import { connectLocal } from './comet.js'
import { outstanding } from './jobs.js'
import { file, git, hash, locked, save, records, type Repo } from './workspace.js'
import type { Config } from './schema.js'
import {
  index,
  logDir,
  featureRef,
  noteDir,
  modules,
  entries,
  heading,
  targets,
  type Entry,
  type Edit,
} from './catalog.js'
import { readCatalog, migrateIndex } from './catalog-migration.js'
import { codePath, lookup, affected, checkPaths, changeIndex, retireIndex } from './module-index.js'
import { syncIndex } from './index-sync.js'
import { history, search } from './history.js'

const lines = (s: string) => (s.includes('\r\n') ? '\r\n' : '\n')
function describe(entry: Entry) {
  return [
    '### ' + heading(entry),
    '代码 ' + entry.sources.join(' '),
    ...entries(entry).map((e) => '入口 ' + e.key + (e.name === e.key ? '' : ' ' + e.name) + ' ' + e.target),
    ...(entry.tests ?? []).map((p) => '测试 ' + p),
    ...(entry.refs ?? []).map((p) => '依据 ' + p),
    entry.note,
    entry.description,
  ]
    .filter(Boolean)
    .join('\n')
}
function checkBudget(c: Config, name: string, data: string) {
  if (Buffer.byteLength(data) > c.documents.noteBudgetKiB * 1024) throw Error(name + ' 超过笔记容量，请整理')
}
export function notes(r: Repo, c: Config, topic?: string) {
  const changed = topic === '--changed'
  const all = modules(readCatalog(r).catalog)
  const selected = changed ? affected(r, all) : all.filter((m) => !topic || m.id === topic)
  for (const entry of selected) {
    const { note } = entry
    const sources = targets(entry)
    const raw = describe(entry)
    const missing = sources.filter((p) => !fs.existsSync(file(r.root, p)))
    if (!changed) checkPaths(r, sources)
    if (!note || (changed && missing.length)) {
      console.log(raw, missing.length ? '\n索引待核对 ' + missing.join('、') : '')
      continue
    }
    if (!note.endsWith('.md')) throw Error('请核对模块笔记路径')
    checkPaths(r, [note])
    const data = body(r, note)
    checkBudget(c, note, data)
    let last = ''
    try {
      last = git(r.root, '--literal-pathspecs', 'log', '-1', '--format=%H', '--', note)
    } catch {
      // A new repository may have no HEAD. Still show the note without claiming it is current.
      console.warn('无法确认笔记的 Git 历史。')
    }
    const stale =
      !last ||
      git(r.root, '--literal-pathspecs', 'log', '-1', '--format=%H', last + '..HEAD', '--', ...sources) ||
      git(r.root, '--literal-pathspecs', 'status', '--porcelain', '--', ...sources)
    console.log(raw, stale ? '\n可能过期，请先核对源码。' : '')
    if (topic || changed) console.log(data)
  }
  if (!selected.length) {
    if (topic && !changed) throw Error('找不到模块 ' + topic)
    console.log(changed ? '没有匹配本次改动的模块。' : '请用 index set 登记模块。')
  }
}

// No history search, model calls or automatic capture of prompts/diffs during writes.
function field(s: string | undefined, max: number) {
  const v = s?.trim()
  if (
    v &&
    /-----BEGIN [\w ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9._~-]{10,}|\b(?:api[_-]?key|password|access[_-]?token)\s*[:=]\s*["']?[^\s"']{8,}/i.test(
      v,
    )
  )
    throw Error('请移除私密字段，仅保留脱敏结论')
  if (
    !v ||
    !/[\p{L}\p{N}]/u.test(v) ||
    /[\u0000-\u001f\u007f]|<!--|-->|^(?:TODO|TBD|待补充)$/i.test(v) ||
    v.length > max
  )
    throw Error('请提供单行有效内容，每项最多 ' + max + ' 字符')
  return v
}
export function connectNotes(r: Repo) {
  publish(
    r,
    () =>
      connectLocal(
        r,
        [
          logDir,
          noteDir,
          ...[...records.legacyLogs, ...records.legacyNotes].filter((p) => fs.existsSync(file(r.root, p))),
        ].map((p) => p + '/**/*.md'),
      ),
    '已接入本地 Comet。',
  )
}

function publish(r: Repo, prepare: () => Edit[], empty = '没有自动迁移的路径。') {
  if (workerId()) throw Error('项目记录由主会话维护')
  const edits = locked(r.state, () => {
    if (outstanding(r)) throw Error('有运行或待复验任务，请收尾后再写项目记录')
    const plan = prepare()
    const writes = plan.flatMap(({ name, before, after }) => {
      if (before === after) return []
      const target = file(r.root, name)
      const actual = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''
      if (actual === after) return []
      if (actual.replace(/^\uFEFF/, '') !== before) throw Error('文件已变化，请先复核 ' + name)
      return [{ target, actual, after }]
    })
    for (const { target, actual, after } of writes) {
      if ((fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '') !== actual)
        throw Error('文件已变化，请先复核 ' + target)
      save(target, actual.startsWith('\uFEFF') ? '\uFEFF' + after : after)
    }
    return plan.map((e) => e.name)
  })
  if (!edits.length) return console.log(empty)
  console.log(edits.join('\n'))
  try {
    if (
      git(
        r.root,
        '--literal-pathspecs',
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '-z',
        '--',
        ...edits,
      )
    )
      console.warn('记录被 Git 忽略，重新克隆不会带回，请按项目隐私要求备份。')
  } catch {
    console.warn('记录已写入，未确认 Git 跟踪状态。')
  }
}

export function recordWork(r: Repo, args: string[], now = new Date()) {
  if (args.length !== 3) throw Error('history add "模块与主题" "路径、改动及原因" "实测与缺口"')
  const title = field(args[0], 72),
    decision = field(args[1], 600),
    proof = field(args[2], 600)
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-')
  const token = title.split(/\s/, 1)[0]
  const ref = featureRef(token)
  const topic = ref ? title.slice(token.length).trim() : title
  const tag = (ref ? token + '~' : '') + topic.replace(/[^\p{L}\p{N}._-]+/gu, '-')
  const after = '# ' + title + '\n\n' + stamp + '\n\n' + decision + '\n\n验证与边界　' + proof + '\n'
  const suffix = '/' + stamp + '-' + tag + '-' + hash(after).slice(0, 12) + '.md'
  publish(r, () => {
    // A same-day retry after update must still find its existing record.
    const name =
      ([logDir, ...records.legacyLogs].find((dir) => fs.existsSync(file(r.root, dir + suffix))) ?? logDir) +
      suffix
    const before = body(r, name)
    if (fs.existsSync(file(r.root, name)) && before.replace(/\r\n/g, '\n') !== after)
      throw Error('同名记录已修改，保留原文 ' + name)
    if (ref && !before) {
      const catalog = readCatalog(r).catalog
      const m = catalog.modules[ref.module]
      if (!m?.entries || !Object.hasOwn(m.entries, ref.key))
        throw Error('未知功能标识 ' + token + '，请核对模块 ID 和功能键')
    }
    const edits = [{ name, before, after: before || after }]
    try {
      const update = syncIndex(r)
      if (update.before !== update.after) edits.push(update)
    } catch {
      console.warn('索引未自动迁移，请核对后运行 index sync。')
    }
    return edits
  })
}

function setLesson(source: string, key: string, content: string) {
  // Only replace this key's own, unchanged line. Preserve other keys and handwritten sections.
  const prefix = '- **' + key + '** '
  const remove = content === '--drop'
  const rendered = prefix + content
  const sign = (s: string) => s + ' <!-- aw:' + hash(s).slice(0, 12) + ' -->'
  const rows = source.split('\n')
  const matches = rows.filter((row) => row.startsWith(prefix))
  if (!matches.length) {
    if (remove) return source
    const nl = lines(source)
    return source + (source.endsWith('\n') ? '' : nl) + nl + sign(rendered) + nl
  }
  const old = matches[0].replace(/\r$/, '')
  if (matches.length !== 1 || old !== sign(old.split(' <!-- aw:')[0]))
    throw Error('经验条目重复或已手改，请核对原文再合并')
  if (remove) {
    const at = rows.indexOf(matches[0])
    rows.splice(at, 1)
    if (at > 0 && !rows[at - 1].trim()) rows.splice(at - 1, 1)
    return rows.join('\n')
  }
  rows[rows.indexOf(matches[0])] = sign(rendered) + (matches[0].endsWith('\r') ? '\r' : '')
  return rows.join('\n')
}

export function setNote(r: Repo, c: Config, args: string[]) {
  const id = field(args[0], 48),
    key = field(args[1], 64),
    lesson = field(args[2], 600)
  if (/[*\x60]/.test(key) || args.slice(3).some((s) => s.startsWith('--')))
    throw Error('请用简短条目键和完整代码路径')
  publish(r, () => {
    const original = lookup(r, id)
    const { existing, name } = original
    const indexEdit = changeIndex(r, id, args.slice(3), name, original)
    if (lesson === '--drop' && (!existing?.note || args.length !== 3))
      throw Error('删除经验只需已登记的模块和键')
    if (existing?.note && existing.note !== name) throw Error('已有同名或自定义索引，请核对原文再合并')
    const before = body(r, name)
    if (existing?.note && !before) throw Error('已登记的笔记不存在或为空，请先核对')
    if (
      !existing?.note &&
      fs.existsSync(file(r.root, name)) &&
      before !== setLesson('# ' + id + '\n', key, lesson)
    )
      throw Error('请先核对未登记的同名笔记')
    const after = setLesson(before || '# ' + id + '\n', key, lesson)
    checkBudget(c, name, after)
    return [{ name, before, after }, indexEdit]
  })
}

export function recall(r: Repo, args: string[]) {
  const { values, positionals, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      comet: { type: 'boolean' },
      deep: { type: 'boolean' },
      path: { type: 'string' },
      phase: { type: 'string' },
      operation: { type: 'string' },
    },
  })
  const { comet, deep, path, phase, operation } = values
  const flags = tokens.filter((t) => t.kind === 'option')
  if (
    positionals.length !== 1 ||
    (deep && comet) ||
    flags.length !== Object.keys(values).length ||
    (flags.length && !comet && !deep)
  )
    throw Error('search 路径或关键词，限定范围请用 --comet，可加 --path、--phase、--operation 各一次')
  const query = field(positionals[0], 160)
  if (!comet && !deep) return search(r, query)
  return search(r, query, {
    path: path === undefined ? undefined : codePath(r, field(path, 1024).replaceAll('\\', '/')),
    phase: phase === undefined ? undefined : field(phase, 64),
    operation: operation === undefined ? undefined : field(operation, 64),
  })
}

function manageIndex(r: Repo, args: string[]) {
  const [op, id, ...rest] = args
  if (op === 'set' && id) return publish(r, () => [changeIndex(r, id, rest)])
  if (op === 'retire' && id && args.length === 2) return publish(r, () => retireIndex(r, id), '模块已停用。')
  if (args.length === 1) {
    if (op === 'sync')
      return publish(r, () => {
        migrateIndex(r)
        const edit = syncIndex(r)
        return edit.before === edit.after ? [] : [edit]
      })
    if (op === 'connect-comet') return connectNotes(r)
    if (op === 'affected') {
      const hits = affected(r, modules(readCatalog(r).catalog))
      const rows = hits.slice(0, 10).map((m) => {
        const missing = targets(m).filter((p) => !fs.existsSync(file(r.root, p)))
        return m.id + (missing.length ? ' 待核对 ' + missing[0] : '')
      })
      if (hits.length > 10) rows.push('还有 ' + (hits.length - 10) + ' 个模块，详见 ' + index)
      return console.log(
        Array.from(rows.join('\n') || '没有匹配本次改动的模块。')
          .slice(0, 1000)
          .join(''),
      )
    }
  }
  throw Error(
    'index set 模块 [完整代码路径...] [--name 名称] [--entry 功能键[=显示名] 文件#符号] [--test 测试路径] [--ref 文档] [--drop 功能] | retire 模块 | affected | sync | connect-comet',
  )
}

// Old spellings remain input adapters for installed project rules and scripts.
export function projectKnowledge(r: Repo, loadConfig: () => Config, action: string, args: string[]) {
  if (action === 'search' || action === 'recall') return recall(r, args)
  if (action === 'history' && args[0] !== 'add') return history(r, args)
  // Reads also work on a plain Git checkout. Keep project validation for every mutation.
  const c = loadConfig()
  if (action === 'record') return recordWork(r, args)
  if (action === 'history') return recordWork(r, args.slice(1))
  if (action === 'index') return manageIndex(r, args)
  if (args[0] === '--connect') return manageIndex(r, ['connect-comet', ...args.slice(1)])
  if (args[0] === '--set' || (args[0] === 'set' && args.length > 1)) return setNote(r, c, args.slice(1))
  if (args.length > 1) throw Error('notes [模块] | notes set 模块 键 经验或--drop [代码路径...]')
  return notes(r, c, args[0])
}
