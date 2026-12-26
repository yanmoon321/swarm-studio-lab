import { probeModule } from './swarm-native-probe.js'

type Input = {
  preset?: string
  scope?: string[]
  writers?: string
  probe?: string
  'context-file'?: string
  'isolated-tools'?: string
  'node-deps'?: boolean
  'typed-contracts'?: boolean
  'reuse-session'?: boolean
  'reuse-agy-session'?: boolean
}

// Expand only host flags, before the ordinary permission and compatibility
// checks. A document cannot pick a route, authorize dependencies or add paths.
export function executionPreset(v: Input, ordinary: boolean, configuredWriters?: string | number) {
  if (v.preset === undefined) return
  if (v.preset !== 'fast' || !ordinary) throw Error('--preset fast 仅用于普通 delegate --write')
  const common = {
    'compact-startup': true, metrics: true,
    ...(v.writers === undefined && configuredWriters === undefined ? {writers:'auto'} : {}),
  }
  // Session reuse and review-only isolation are explicit execution choices.
  // Never upgrade them to an all-new set of worker threads.
  if (v['reuse-session'] || v['reuse-agy-session'] || v['isolated-tools'] === 'review')
    return {flags:common, note:'沿用指定会话或验收通道'}
  // Without a document, only the host's explicit all-tools isolation can
  // opt a board goal into the restricted route. Existing fast calls that
  // merely constrain ownership must keep their original execution channel.
  const boardGoal = v['context-file'] === undefined && v['isolated-tools'] === 'all'
  if (!v.scope?.length || (!v['context-file'] && !boardGoal))
    return {flags:common, note:'未同时指定共享需求和写入范围，沿用通常通道'}
  if (boardGoal && v['typed-contracts']) throw Error('公开接口需要 --context-file 指定共享需求')
  if (v['isolated-tools'] !== undefined && v['isolated-tools'] !== 'all')
    throw Error('--isolated-tools 需要 review 或 all')
  const paths = v.scope
  const probe = v.probe ?? ['node','python'].find(lang => paths.every(p=>probeModule(p,lang)))
  if (!probe) throw Error('无法从授权范围确定断言语言，请提供 --probe node 或 python')
  return {
    flags: {
      ...common, probe, 'repo-map':true, 'isolated-tools':'all', 'sandbox-checks':true,
      'prefetch-references':true, 'overlap-review':true, 'prepared-review':true, 'compact-review':true,
      ...(v['node-deps'] && !v['typed-contracts'] ? {'draft-checks':true} : {}),
    },
    boardGoal,
    note:'受限工具 · ' + probe + (boardGoal ? ' · 沿用首条任务原文' : '') + ' · 预读与预备验收按条件启用',
  }
}
