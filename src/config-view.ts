import fs from 'node:fs'
import { thresholds, taskSizePolicy } from './size.js'
import { readProject, readLocal, localYaml, hasYaml } from './yaml-config.js'
import { type Repo, projectYaml, projectJson, asset, json } from './workspace.js'
import { resolveConfig } from './config.js'
import { rolePolicy } from './roles.js'
import type { Config } from './schema.js'
import { capabilities as describe, detected } from './providers.js'
import { discover } from './models.js'

// Render the same effective choices that dispatch uses. Initialization never probes a model.
export function introduce(r: Repo, c: Config) {
  const available = detected(r.state)
  const label = (id: string) => (id === 'auto' ? '未检测到' : available.includes(id) ? id : id + '（不可用）')
  const example = available.find((id) => id !== rolePolicy(c, 'review').platform) ?? available[0]
  const cell = (value: string) => value.replace(/\r?\n/g, ' ').replaceAll('|', '\\|')
  const table = Object.entries(c.roles).map(([name, role]) => {
    const {
      platform,
      readOnly,
      fallback: { provider: backup },
    } = rolePolicy(c, name)
    return (
      '| ' +
      [
        name,
        role.description || '按任务书',
        readOnly ? '是' : '否',
        label(platform),
        role.model || (platform === 'auto' ? '—' : '平台默认'),
        role.effort || (platform === 'auto' ? '—' : '平台默认'),
        backup ? label(backup) : '无',
      ]
        .map(cell)
        .join(' | ') +
      ' |'
    )
  })
  console.log(
    [
      '首次接入完成。请向用户展示以下分工，无需等待确认。',
      '本机可用平台 ' + (available.join('、') || '未检测到外部 CLI，仍可按宿主能力使用原生子代理') + '。',
      '',
      '| 角色 | 职责 | 只读 | 执行平台 | 模型 | 推理档位 | 备用平台 |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      ...table,
      '',
      '主会话负责派发和复验，普通开发主动派给子代理，小改可直做。' +
        (r.host === 'claude'
          ? '由 Claude 承担的分工用原生子代理，其他平台通过 Swarm 委派。'
          : '需要子代理时优先通过 Swarm 自动委派。') +
        '各角色按表中平台执行，设置了 swarmPlatforms 的工作成员按列表分配。',
      '可以直接开始。想改分工时告诉主会话即可。' +
        (example && c.roles.review ? '例如“以后让 ' + example + ' 负责审查”。' : ''),
    ].join('\n'),
  )
}

export function explainLegacyApproval(r: Repo) {
  if (readProject(r).preferences?.autoReview === true)
    console.warn(
      '已忽略项目 preferences.autoReview。仅本机可用 agent-workflow config set providers.codex.autoApproval true 授权 Codex 写入自动审批。',
    )
}

export async function showConfig(r: Repo, asJson: boolean, queryModels: boolean, value?: string) {
  explainLegacyApproval(r)
  const shared = hasYaml(r) ? projectYaml(r.root) : projectJson(r.root),
    local = localYaml(r)
  const pathFor = (role: string) => asset(r.root, 'roles/' + role + '.md')
  const overrides = readLocal(r),
    c = resolveConfig(r, overrides),
    available = detected(r.state)
  if (overrides['providers.codex.autoApproval'] === true && !c.providers.codex.autoApproval)
    console.warn('本机配置已被 Git 跟踪，已忽略 Codex 自动审批授权。')
  if (queryModels && value && !available.includes(value)) throw Error('本机没有可用的 ' + value)
  const discovery = queryModels
    ? Object.fromEntries(
        await Promise.all(
          (value ? [value] : available).map(async (id) => [id, await discover(r, id)] as const),
        ),
      )
    : undefined
  // Keep the config show interface flat, exposing only active role overrides.
  for (const k of Object.keys(overrides)) {
    const item = overrides[k]
    if (k.startsWith('roles.') && item && typeof item === 'object') {
      if (rolePolicy(c, k.split('.')[1]).platform === item.platform) overrides[k] = item.value
      else delete overrides[k]
    }
  }
  const source = (k: string) => ({ file: Object.hasOwn(overrides, k) ? local : shared, key: k })
  const roles = Object.entries(c.roles).map(([name, role]) => {
    const { platform: p, fallback, readOnly } = rolePolicy(c, name)
    const prefix = 'roles.' + name + '.'
    const src = (k: 'model' | 'effort') => source(prefix + k)
    const model = role.model || null
    const effort = role.effort || null
    const details = discovery?.[p]
    return {
      name,
      description: role.description ?? '',
      instructions: fs.existsSync(pathFor(name)) ? pathFor(name) : null,
      readOnly,
      platform: p,
      swarmPlatforms: role.swarmPlatforms,
      swarmWriters: role.swarmWriters,
      provider: p,
      available: available.includes(p),
      fallback: fallback.provider,
      model,
      effort,
      effective: details && {
        model: model ?? details.model,
        effort: effort ?? (model && model !== details.model ? null : details.effort),
        modelSource: model ? src('model').file : details.source,
        effortSource: effort ? src('effort').file : details.source,
      },
      source: {
        platform: source(role.platform ? prefix + 'platform' : 'defaults.platform'),
        provider: source(role.platform ? prefix + 'platform' : 'defaults.platform'),
        fallback: source(fallback.inherited ? 'defaults.fallback' : prefix + 'fallback'),
        model: src('model'),
        effort: src('effort'),
      },
    }
  })
  const capabilities = available.map((p) => describe(p, r.state))
  const sizeChecks = taskSizePolicy(c.guards)
  if (asJson)
    console.log(
      json({
        shared,
        local,
        host: r.host ?? null,
        available,
        overrides,
        roles,
        capabilities,
        discovery,
        guards: { ...thresholds, ...c.guards },
        taskSizePolicy: sizeChecks,
        defaults: c.defaults,
        preferences: c.preferences,
        providers: c.providers,
      }),
    )
  else {
    console.table(
      roles.map(
        ({
          name,
          description,
          readOnly,
          provider,
          swarmPlatforms,
          swarmWriters,
          available,
          fallback,
          model,
          effort,
          effective,
          source,
        }) => ({
          角色: name,
          用途: description,
          只读: readOnly ? '是' : '否',
          执行平台: provider,
          Swarm成员: swarmPlatforms?.join('、') || '跟随角色',
          作者人数: name === 'build' ? swarmWriters ?? 'open' : '',
          已检测: available,
          备用平台: fallback ?? '无',
          模型: effective?.model ?? model ?? '平台默认',
          推理档位: effective?.effort ?? effort ?? '平台默认',
          模型来源: model ? (source.model.file === local ? '本机' : '项目') : '执行平台',
        }),
      ),
    )
    for (const [id, d] of Object.entries(discovery ?? {}))
      console.log(id, d.source, d.model ?? '平台默认', d.effort ?? '', d.models.map((m) => m.id).join(', '))
    console.log('派发检查', { ...thresholds, ...c.guards }, sizeChecks)
    console.log(
      'Codex 写入自动审批',
      c.providers.codex.autoApproval,
      '\nagy 写入模式',
      c.providers.agy.mode,
      '\n团队',
      shared,
      '\n本机',
      local,
      '\n检测到可执行文件不代表模型已获授权，实际访问以运行结果为准。',
    )
  }
}
