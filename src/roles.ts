import type { Config } from './schema.js'

export const roleDefaults = { platform: null, fallback: '', model: '', effort: '' } as const

// Shared by native child sessions and external prompts, never the coordinator briefing.
export const repairRule =
  '修错时，若两种修法依赖同一假设且同一检查仍失败，第三次改前先做能证伪该假设的最小实验。' +
  '仅当已有证据确认两次独立事故根因相同，须在授权内自行用 correct 防复发。同一事故的重试、返工和重复反馈只算一次。证据不足按单次处理，不例行查历史。'
export const reportRule =
  '范围内自行核查。简报结论、改动、验证结果及证据位置，保留失败、风险和未验证项。勿贴长日志或把排查交回主会话。'

// Empty fallback inherits. Explicit null opts out, including in historical configurations.
export function rolePolicy(c: Config, name: string) {
  const role = c.roles[name] ?? {}
  const platform = role.platform ?? c.defaults.platform
  const inherited = role.fallback === undefined || role.fallback === ''
  const selected = inherited ? c.defaults.fallback : role.fallback
  return {
    ...role,
    platform,
    readOnly: Boolean(role.readOnly || name === 'review' || name === 'final'),
    fallback: { inherited, provider: selected === platform ? null : (selected ?? null) },
  }
}
