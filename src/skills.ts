import fs from 'node:fs'
import path from 'node:path'
import type { Host } from './host-context.js'
import { reviewSkills } from './docs.js'
import { manifest, type Plan } from './hosts.js'
import { file, hash, parse, save, skillsDir, text, type Repo } from './workspace.js'

const primary = 'agent-workflow'
const names = [primary, ...reviewSkills]

function skillBase(host?: Host) {
  return (host === 'claude' ? '.claude' : '.agents') + '/skills/'
}

function hasSkills(plan: Plan, host: Host) {
  return names.some((name) => plan.assets[skillBase(host) + name + '/SKILL.md'])
}

export function skillsInstalled(r: Repo, host: Host) {
  return names.every((name) => fs.existsSync(path.join(r.root, skillBase(host), name, 'SKILL.md')))
}

function resources(name: string) {
  const refs = path.join(skillsDir, name, 'references')
  const files = fs.existsSync(refs) ? fs.readdirSync(refs).sort() : []
  return [
    'SKILL.md',
    ...files.filter((n) => n.endsWith('.md')).map((n) => 'references/' + n),
    name === primary ? 'agents/openai.yaml' : 'LICENSE',
  ]
}

function source(name: string, part: string) {
  return file(skillsDir, part === 'LICENSE' ? 'LICENSE.pstack' : name + '/' + part)
}

// Derive the expected tree from the local distribution, never from a project
// manifest. The installation and the read-only check share a single mapping.
export function bundledSkills(base: '.agents' | '.claude') {
  return names.flatMap(name => resources(name).map(part =>
    [base + '/skills/' + name + '/' + part, source(name, part)] as const))
}

export function managedSkillDoc(r: Repo, name: string) {
  if (!/^\.(agents|claude)\/skills\/[^/]+\/(SKILL|references\/[^/]+)\.md$/.test(name)) return false
  if (name.includes('/skills/agent-workflow/')) return true
  const installed = file(r.root, manifest)
  return fs.existsSync(installed) && Object.hasOwn(parse(installed).assets, name)
}

export function syncProjectSkills(r: Repo, plan: Plan, remove: boolean, claude: boolean) {
  const current = skillBase(r.host ?? (claude ? 'claude' : undefined))
  for (const target of ['codex', 'claude'] as const) {
    const requested = current === skillBase(target) || (claude && target === 'claude')
    if (hasSkills(plan, target) || (!remove && requested)) syncSkills(r, plan, target, remove)
  }
}

export function syncSkills(r: Repo, plan: Plan, host: Host, remove = false) {
  const parent = file(r.root, skillBase(host))
  for (const name of names) {
    const base = skillBase(host) + name + '/'
    const owned = plan.assets[base + 'SKILL.md']
    const dir = path.join(parent, name)
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    // A same-name skill may be a symlink or a partial installation from a different manager.
    if ((stat && !stat.isDirectory()) || (remove && !owned)) continue
    const parts = resources(name)
    if (!owned && stat && parts.some((part) => fs.lstatSync(path.join(dir, part), { throwIfNoEntry: false })))
      continue
    let modified = false
    for (const part of parts) {
      if (remove && part === 'LICENSE' && modified) continue
      const rel = base + part
      const dst = file(r.root, rel)
      const existing = fs.existsSync(dst) ? text(dst).replace(/\r\n/g, '\n') : undefined
      if (existing !== undefined && hash(existing) !== plan.assets[rel]) {
        if (part === 'SKILL.md' && (!remove || name !== primary)) break
        modified = true
        continue
      }
      if (remove) {
        if (existing !== undefined && plan.assets[rel]) fs.unlinkSync(dst)
        continue
      }
      const body = text(source(name, part)).replace(/\r\n/g, '\n')
      if (existing !== body) save(dst, body)
      plan.assets[rel] = hash(body)
    }
  }
}
