import * as fs from 'node:fs'
import { file, asset, locked, meta, skillsDir, save, text, records, type Repo } from './workspace.js'

export type Kind = 'guide' | 'handoff'
export const documentTemplates = ['TASK', 'GUIDE', 'HANDOFF', 'NOTE', 'DESIGN', 'REVIEW']
export const reviewSkills = ['reflect', 'correct', 'no-prose']
export const retiredTemplates = ['RETRO', ...reviewSkills.map((name) => name.toUpperCase())]
export const templateNames = [...documentTemplates, ...retiredTemplates]

export function template(r: Repo, name: string) {
  const key = name?.toUpperCase()
  if (!templateNames.includes(key)) throw Error('请指定模板名称')
  const rel = 'templates/' + key + '.md'
  if (!retiredTemplates.includes(key)) return text(asset(r.root, rel))
  // Older versions of --full allowed projects to customize these prompts.
  const local = file(r.root, meta + '/' + rel)
  const entry = key === 'RETRO' ? 'reflect' : key.toLowerCase()
  return text(fs.existsSync(local) ? local : file(skillsDir, entry + '/SKILL.md'))
}
export function body(r: Repo, target: string) {
  const f = file(r.root, target)
  if (!fs.existsSync(f)) return ''
  if (!fs.statSync(f).isFile() || fs.statSync(f).size > 2_000_000)
    throw Error('文档必须为不超过 2 MB 的普通文件')
  return text(f)
}
function sections(s: string) {
  const map = new Map<string, string>()
  let key = '',
    fence = ''
  for (const line of s.split(/\r?\n/)) {
    const delim = line.match(/^ {0,3}(\x60{3,}|~{3,})/)?.[1]
    if (delim) {
      if (!fence) fence = delim
      else if (delim.startsWith(fence)) fence = ''
      continue
    }
    if (!fence && line.startsWith('## ')) {
      key = line.slice(3).trim()
      map.set(key, '')
    } else if (key) map.set(key, map.get(key) + line + '\n')
  }
  return map
}
export function validate(r: Repo, kind: Kind, target: string) {
  if (!['handoff', 'guide'].includes(kind)) throw Error('文档类型应为 handoff 或 guide')
  const required = sections(template(r, kind)),
    actual = sections(body(r, target))
  if (!required.size) throw Error('模板缺少二级标题')
  return [...required]
    .filter(([name, s]) => {
      const v = actual.get(name)?.trim()
      return !v || v === s.trim() || /^(?:<[^>\n]+>|TODO|TBD|待补充|\.{3})$/i.test(v)
    })
    .map(([name]) => name)
}
export function handoffPrompt(r: Repo, target: string) {
  const sectionsMap = sections(body(r, target))
  return sectionsMap.get('新会话提示词')?.trim() ?? ''
}
export function backlog(r: Repo, [action, ...args]: string[]) {
  const current = records.backlog
  const name = [current, ...records.legacyBacklogs].find((n) => fs.existsSync(file(r.root, n))) ?? current
  const dst = file(r.root, name)
  locked(r.state, () => {
    const old = fs.existsSync(dst) ? text(dst) : text(asset(r.root, 'templates/BACKLOG.md'))
    if (!action || action === 'list') {
      console.log(old)
      return
    }
    if (action === 'add' && args.join(' ').trim() && !/[\r\n]/.test(args.join(' '))) {
      const id = Math.random().toString(36).slice(2, 10)
      save(dst, old.trimEnd() + '\n- [ ] ' + id + ' ' + args.join(' ') + '\n')
      console.log(id)
      return
    }
    if (action === 'close' && args.length === 1 && /^[a-z0-9]+$/.test(args[0])) {
      const next = old
        .split('\n')
        .map((l) => (l.startsWith('- [ ] ' + args[0] + ' ') ? l.replace('[ ]', '[x]') : l))
        .join('\n')
      if (next === old) throw Error('待办不存在或已关闭')
      save(dst, next)
      return
    }
    throw Error('backlog list | add <内容> | close <编号>')
  })
}
