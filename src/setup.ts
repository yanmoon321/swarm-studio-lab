import { data, templateYaml, normalizeProject } from './yaml-config.js'
import { providerNames } from './providers.js'
import { validateConfig } from './config.js'
import { roleDefaults } from './roles.js'
import { type Config } from './schema.js'
import { type Repo, hasConfig } from './workspace.js'

export async function setup(r: Repo, args: string[]) {
  const index = args.indexOf('--config')
  const input = index < 0 ? null : args.splice(index, 2)[1]
  const i = args.indexOf('--preset')
  const choice = i < 0 ? 'minimal' : args.splice(i, 2)[1]
  if (!['minimal', 'multi-role'].includes(choice)) throw Error('请选择 minimal 或 multi-role')
  if (hasConfig(r.root)) {
    if (input || i >= 0) throw Error('已有配置，请直接编辑 .agent-workflow/config.yaml，避免覆盖')
    return
  }
  const c = data(templateYaml()) as Config
  if (choice === 'multi-role') {
    c.roles.architect = { description: '设计边界与技术方案', readOnly: true }
    c.roles['spec-review'] = { description: '复核需求、计划和验收条件', readOnly: true }
  }
  if (index >= 0) {
    if (!input) throw Error('请单独指定 --config <配置文件>')
    const supplied = data(input)
    const legacy = /\.json$/i.test(input)
    if (legacy && supplied.providers) {
      supplied.roles = { ...c.roles, ...supplied.roles }
      supplied.defaults ??= {}
      if (!supplied.defaults.platform && !supplied.defaults.primary && !supplied.defaults.executor)
        supplied.defaults.platform = c.defaults.platform
    }
    const preset = normalizeProject(r, supplied, legacy)
    for (const key of Object.keys(preset)) if (!Object.hasOwn(c, key)) throw Error('未知配置项 ' + key)
    for (const key of ['defaults', 'documents', 'guards', 'checks', 'preferences'] as const)
      Object.assign(c[key], preset[key])
    for (const [name, v] of Object.entries(preset.providers ?? {})) {
      if (!providerNames(r.state).includes(name)) throw Error('未知平台 ' + name)
      c.providers[name] ??= {}
      Object.assign(c.providers[name], v)
    }
    for (const [role, v] of Object.entries(preset.roles ?? {})) {
      if (!/^[a-z][a-z0-9_-]*$/i.test(role) || !v || typeof v !== 'object') throw Error('无效角色配置')
      c.roles[role] = { ...(Object.hasOwn(c.roles, role) ? c.roles[role] : {}), ...v }
    }
  }
  for (const name of Object.keys(c.roles)) c.roles[name] = { ...roleDefaults, ...c.roles[name] }
  return validateConfig(r.root, c)
}
