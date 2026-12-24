import { platformId } from './host-context.js'
import path from 'node:path'
import { workerId } from './actor.js'
import { data, readLocal, saveLocal, readProject, saveProject, settingKey } from './yaml-config.js'
import { type Repo, locked, json, save } from './workspace.js'
import { resolveConfig, validateConfig } from './config.js'
import { rolePolicy, roleDefaults } from './roles.js'
import {
  builtin,
  capabilities as describe,
  detected,
  registered,
  validName,
  type Provider,
  validateAdapter,
} from './providers.js'
import { showConfig } from './config-view.js'

export async function settings(r: Repo, args: string[]) {
  const [op = 'show', rawKey, rawValue, ...rest] = args.filter((a) => a !== '--json')
  const key = rawKey && settingKey(rawKey)
  const value =
    rawValue && ((op === 'set' && /\.(platform|fallback)$/.test(key)) || key === '--models')
      ? platformId(rawValue)
      : rawValue
  if (op === 'show' && ((key && key !== '--models') || rest.length))
    throw Error('config show [--json] [--models [ID]]')
  if (op !== 'show')
    locked(r.state, () => {
      if (workerId()) throw Error('执行者不能修改配置')
      if ((op === 'platform' || op === 'executor') && key && !rest.length) {
        const id = value ? key : 'generic'
        if (!validName(id) || builtin(id)) throw Error('自定义名称无效或与内置平台冲突 ' + id)
        const spec = validateAdapter(data(value ?? key))
        if (id === 'generic') save(path.join(r.state, 'executor.json'), json(spec))
        else save(path.join(r.state, 'executors.json'), json({ ...registered(r.state), [id]: spec }))
        return
      }
      if (
        op === 'role' &&
        /^[a-z][a-z0-9_-]*$/i.test(key) &&
        key !== 'constructor' &&
        value?.trim() &&
        rest.every((v) => v === '--readonly')
      ) {
        const team = readProject(r)
        team.roles[key] = {
          ...(team.roles[key] ?? roleDefaults),
          description: value,
          ...(rest.length ? { readOnly: true } : {}),
        }
        validateConfig(r.root, team)
        saveProject(r.root, team)
        return
      }
      if (!key || rest.length || (op !== 'set' && op !== 'unset') || (op === 'set') !== (value !== undefined))
        throw Error(
          'config show [--json] | set <键> <值> | unset <键> | role <名称> <职责> [--readonly] | platform [名称] <本机 JSON>',
        )
      if (/^providers\.[^.]+\.(model|effort)$/.test(key))
        throw Error('模型配置已统一到 roles.<角色>.model 和 roles.<角色>.effort')
      const next = readLocal(r)
      const previous = key.endsWith('.platform') ? resolveConfig(r, next) : undefined
      if (op === 'unset') delete next[key]
      else if (key.endsWith('.swarmPlatforms')) next[key] = value.split(',').map((p) => p.trim())
      else if (key.endsWith('.swarmWriters')) next[key] = /^[1-6]$/.test(value) ? Number(value) : value
      else if (key === 'providers.codex.autoApproval' || key === 'preferences.autoReview') {
        if (value !== 'false' && (value !== 'true' || key === 'preferences.autoReview'))
          throw Error(key + ' 无效，请用 providers.codex.autoApproval true 或 false')
        delete next['preferences.autoReview']
        next['providers.codex.autoApproval'] = value === 'true'
      } else if (
        [
          'preferences.stallMinutes',
          'preferences.rethinkAfter',
          'defaults.timeoutMinutes',
          'guards.maxFiles',
          'guards.maxCriteria',
          'guards.subagentContextTokens',
        ].includes(key) &&
        value === 'null'
      )
        next[key] = null
      else {
        if (key === '__proto__' || key.startsWith('integrations.')) throw Error('无效设置')
        next[key] =
          /\.(?:limit|stallMinutes|rethinkAfter|maxFiles|maxCriteria|subagentContextTokens|timeoutMinutes|capacityRetries)$/.test(
            key,
          )
            ? Number(value)
            : value === 'null' && key.endsWith('.fallback')
              ? null
              : value
      }
      const c = resolveConfig(r, next)
      if (key === 'providers.codex.autoApproval' && value === 'true' && !c.providers.codex.autoApproval)
        throw Error('本机配置已被 Git 跟踪，不能授权 Codex 自动审批')
      if (previous) {
        for (const name of Object.keys(c.roles)) {
          if (rolePolicy(c, name).platform === rolePolicy(previous, name).platform) continue
          // Migrate old, unscoped values without losing the user's preference.
          for (const field of ['model', 'effort']) {
            const k = 'roles.' + name + '.' + field
            if (typeof next[k] === 'string')
              next[k] = {
                platform: rolePolicy(previous, name).platform,
                value: next[k],
              }
          }
        }
      }
      if (op === 'set') {
        const provider = (
          key.startsWith('roles.')
            ? rolePolicy(c, key.split('.')[1]).platform
            : key.startsWith('providers.')
              ? key.split('.')[1]
              : c.defaults.platform
        ) as Provider
        const id = key.endsWith('.fallback') ? next[key] : provider
        if (
          id &&
          !(key === 'defaults.platform' && value === 'auto') &&
          /\.(?:platform|fallback|model|effort)$/.test(key) &&
          !detected(r.state).includes(id)
        )
          throw Error('本机没有可用的 ' + id)
        if (/\.(model|effort)$/.test(key)) {
          const field = key.endsWith('.model') ? 'model' : 'effort'
          if (!describe(provider, r.state)[field]) throw Error('执行平台未声明 ' + field + 'Args')
          if (key.startsWith('roles.')) next[key] = { platform: provider, value }
        }
      }
      saveLocal(r, next)
    })
  return showConfig(r, args.includes('--json'), op === 'show' && key === '--models', value)
}
