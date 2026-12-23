import fs from 'node:fs'
import { archives, searchLocal, type KnowledgeScope } from './comet.js'
import { body } from './docs.js'
import { heading, logDir, noteDirs } from './catalog.js'
import { context, rank, type MatchedModule } from './relevance.js'
import { file, records, type Repo } from './workspace.js'

const limit = (s: string, n: number) => {
  const chars = Array.from(s)
  return chars.length <= n ? s : chars.slice(0, n - 1).join('') + '…'
}
function compact(s: string, max: number) {
  return limit(
    s
      .replace(/ <!-- aw:[0-9a-f]{12} -->/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
    max,
  )
}
function prefix(r: Repo, name: string) {
  try {
    const f = file(r.root, name)
    if (!fs.statSync(f).isFile()) return ''
    const fd = fs.openSync(f, 'r')
    try {
      const buf = Buffer.alloc(1024)
      const count = fs.readSync(fd, buf, 0, buf.length, 0)
      return buf
        .toString('utf8', 0, count)
        .replace(/\uFFFD$/, '')
        .replace(/^\uFEFF/, '')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

function excerpt(r: Repo, name: string) {
  return compact(prefix(r, name).replace(/^# .*\r?\n/, ''), 144)
}

type Item = { date: string; kind: string; name: string; path: string; document: string }
function list(r: Repo, dir: string, kind: string, document: string) {
  const abs = file(r.root, dir)
  const rows: Item[] = []
  if (!fs.existsSync(abs)) return rows
  for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
    if (document ? !d.isDirectory() : !d.isFile() || !d.name.endsWith('.md')) continue
    const date = /^(\d{4}-\d\d-\d\d)-/.exec(d.name)?.[1]
    if (!date || /[\x00-\x1f]/.test(d.name)) continue
    const path = dir + '/' + d.name
    rows.push({ date, kind, name: d.name, path, document: document ? path + '/' + document : path })
  }
  return rows
}
function timeline(r: Repo) {
  const items = [
    ...list(r, logDir, '普通', ''),
    ...records.legacyLogs.flatMap((dir) => list(r, dir, '普通', '')),
  ]
  try {
    for (const source of archives(r)) {
      try {
        items.push(...list(r, source.dir, source.kind, source.document))
      } catch {
        console.warn('无法读取 ' + source.kind + ' 归档，结果不完整。')
      }
    }
  } catch {
    console.warn('请核对 Comet 配置，已跳过官方归档。')
  }
  return items
}

function descending(a: Item, b: Item) {
  return b.date.localeCompare(a.date) || b.path.localeCompare(a.path)
}
function ordered(rows: Item[]) {
  return rows.sort(descending)
}

// Explicit literal scan of primary records only. No persistent cache or automatic full-text scan.
export function history(r: Repo, args: string[]) {
  let page = 1,
    scan = false,
    query = ''
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--page') page = Number(args[++i])
    else if (arg === '--text') scan = true
    else if (!query && !arg.startsWith('--')) query = arg
    else throw Error('history [主题] [--text] [--page 页码]')
  }
  if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000 || (scan && !query))
    throw Error('请核对主题和页码')
  const select = scan ? undefined : context(r, query, true).score
  let skipped = 0
  const hits = ordered(
    timeline(r).filter((item) => {
      if (select) return select(item) > 0
      try {
        const content = body(r, item.document)
        if (!content) skipped++
        return content.toLowerCase().includes(query.toLowerCase())
      } catch {
        skipped++
        return false
      }
    }),
  )
  const rows = hits.slice((page - 1) * 5, page * 5).map((item) => limit(item.kind + ' ' + item.path, 185))
  if (skipped) console.warn('未读取 ' + skipped + ' 份主文档，请核对原文。')
  console.log(
    rows.join('\n') +
      (rows.length ? '\n' : '') +
      hits.length +
      ' 条，第 ' +
      page +
      ' 页' +
      (hits.length > page * 5 ? '，还有更多。' : ''),
  )
}

function describe(r: Repo, { m, feature }: MatchedModule) {
  const target = feature ? feature.name + ' ' + feature.target : m.sources[0]
  const hint =
    m.note &&
    noteDirs.some(
      (dir) => m.note!.startsWith(dir + '/') && /^[\p{L}\p{N}._-]+\.md$/u.test(m.note!.slice(dir.length + 1)),
    )
      ? excerpt(r, m.note)
      : ''
  const paths = [target, m.refs?.[0], m.note].filter(Boolean).join(' ')
  return limit('模块（核对现状）' + heading(m) + ' ' + paths, 187) + (hint ? ' ' + hint : '')
}
export function search(r: Repo, query: string, scope?: KnowledgeScope) {
  if (scope) {
    const rows = searchLocal(r, query, scope).map(
      ({ source, content }) => limit(source, 130) + '　' + compact(content, 180),
    )
    const miss = scope.path ? '当前路径未命中，确认路径或去掉 --path 再查。' : '未命中，请核对知识来源及本地文件。'
    console.log(limit(rows.join('\n') || miss, 1000))
    return
  }
  const { score, current } = context(r, query)
  const results = timeline(r).map((item) => ({ item, points: score(item) }))
  // Archive slugs can be opaque. Probe a bounded number of primary titles, never scan bodies here.
  if (!results.some((x) => x.points >= rank.feature)) {
    const recent = results
      .filter((x) => x.item.kind !== '普通')
      .sort((a, b) => descending(a.item, b.item))
      .slice(0, 8)
    for (const row of recent) {
      const title = /^#\s+([^\r\n]+)/.exec(prefix(r, row.item.document))?.[1]
      if (title) row.points = Math.max(row.points, score({ name: title, path: row.item.path }))
    }
  }
  const ranked = results
    .filter((x) => x.points > 0)
    .sort((a, b) => b.points - a.points || descending(a.item, b.item))
  const hits = ranked.map((x) => x.item)
  const first = hits[0]
  const chosen = hits.slice(0, 3)
  // Reserve a slot only when the relevance tier ties. Never displace a stronger result.
  if (chosen.length === 3 && chosen.every((x) => (x.kind === '普通') === (first.kind === '普通'))) {
    const other = ranked.find(
      (x) => (x.item.kind === '普通') !== (first.kind === '普通') && x.points === ranked[2].points,
    )
    if (other) chosen[2] = other.item
  }
  const rows = current.slice(0, 2).map((hit) => describe(r, hit))
  const more = hits.length > chosen.length || current.length > rows.length
  const paths = chosen.map((x) => limit(x.kind + ' ' + x.path, 125))
  const suffix = more ? '\n还有更多，请用 history 或缩小范围。' : ''
  const room = 994 - Array.from(paths.join('\n') + suffix).length
  const lines = rows.map((row) => limit(row, Math.floor(room / (rows.length + (first ? 0.5 : 0)))))
  lines.push(...paths)
  if (first) lines.push(excerpt(r, first.document))
  console.log(
    limit(
      lines.join('\n').trim() || '未命中。可用 history 词 --text 查主文档，或 search --comet 词。',
      1000 - Array.from(suffix).length,
    ) + suffix,
  )
}
