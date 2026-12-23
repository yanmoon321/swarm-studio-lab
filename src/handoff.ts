import { workerId } from './actor.js'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { artifactRoot } from './comet.js'
import { template } from './docs.js'
import { file, git, hash, records, type Repo } from './workspace.js'
import { type Config } from './schema.js'

export const handoffReminder = (r: Repo) => path.join(r.state, 'handoff', hash(r.root))

function directory(r: Repo, c: Config) {
  if (c.documents.handoffDir) {
    file(r.root, c.documents.handoffDir)
    return c.documents.handoffDir.replaceAll('\\', '/').replace(/\/+$/, '')
  }
  const base = artifactRoot(r)
  const dir = path.posix.join(base === 'docs' ? records.root : base, 'handoff')
  file(r.root, dir)
  return dir
}
const legacy = 'docs/HANDOFF.md'
export function latest(r: Repo, c: Config) {
  if (c.documents.handoff !== 'auto') return c.documents.handoff
  const current = directory(r, c)
  const dirs =
    current === records.root + '/handoff' && !c.documents.handoffDir
      ? [current, ...records.legacyHandoffs]
      : [current]
  const found = dirs
    .flatMap((dir) => {
      const abs = file(r.root, dir)
      if (!fs.existsSync(abs)) return []
      return fs
        .readdirSync(abs, { withFileTypes: true })
        .filter((x) => x.isFile() && /^HANDOFF_\d{8}_\d{4}_.+\.md$/.test(x.name))
        .map((x) => ({
          name: dir + '/' + x.name,
          date: x.name.slice(8, 21),
          time: fs.statSync(file(r.root, dir + '/' + x.name)).mtimeMs,
        }))
    })
    .sort((a, b) => b.date.localeCompare(a.date) || b.time - a.time || b.name.localeCompare(a.name))
  return found[0]?.name ?? legacy
}
export function handoffHint(r: Repo, c: Config) {
  try {
    const p = latest(r, c)
    return fs.existsSync(file(r.root, p)) ? '最近的交接文档 ' + p + '。接手前核对当前分支和实际改动。' : ''
  } catch {
    return ''
  }
}
export function prepare(r: Repo, c: Config, title: string, now = new Date()) {
  if (workerId()) throw Error('由主会话整理交接')
  const topic = title.trim().replace(/\s+/g, '-')
  if (!/^[\p{L}\p{N}_-]+$/u.test(topic)) throw Error('请使用简短主题，限文字、数字、连字符和下划线')
  const pad = (v: number) => String(v).padStart(2, '0')
  const stamp =
    now.getFullYear() +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    '_' +
    pad(now.getHours()) +
    pad(now.getMinutes())
  const fixed = c.documents.handoff !== 'auto'
  const prefix = fixed ? '' : directory(r, c) + '/HANDOFF_' + stamp + '_' + topic
  let branch = 'HEAD',
    revision = '尚无提交'
  try {
    branch = git(r.root, 'symbolic-ref', '--short', 'HEAD')
  } catch {
    /* Detached HEAD. */
  }
  try {
    revision = git(r.root, 'rev-parse', '--short', 'HEAD')
  } catch {
    /* Unborn branch. */
  }
  const tpl = template(r, 'handoff')
  for (let i = 1; ; i++) {
    const target = fixed ? c.documents.handoff : prefix + (i === 1 ? '' : '_' + i) + '.md'
    const output = file(r.root, target)
    if (fixed && fs.existsSync(output)) return { target, created: false }
    const prompt =
      '请接手「' +
      topic +
      '」。先阅读项目指引和 ' +
      target +
      '，核对交接分支 ' +
      branch +
      '、基线 ' +
      revision +
      ' 和当前工作树，保留已有修改。检查未结派发和报告，按文档中的已定决策及授权范围，从「下一步」首项继续，逐条验证「目标与当前进度」中的验收条件，报告结果和缺口。'
    const block = '\n\n~~~text\n' + prompt + '\n~~~\n'
    const header = '## 新会话提示词'
    const contains = tpl.includes(header)
    const content = tpl.replace(
      /^# 会话交接\s*$/m,
      '# 会话交接 · ' + topic + '\n\n' + stamp.replace('_', ' ') + ' · ' + branch + ' · ' + revision + '\n',
    )
    const frame = contains
      ? content.replace(/## 新会话提示词\r?\n<[^>]+>/, () => header + block)
      : content + '\n' + header + block
    fs.mkdirSync(path.dirname(output), { recursive: true })
    try {
      fs.writeFileSync(output, frame, { flag: 'wx', mode: 0o600 })
      return { target, created: true }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      if (fixed) return { target, created: false }
    }
  }
}
