import { z } from 'zod'

const id = z.string().regex(/^[a-z][a-z0-9_-]*$/)
const roleName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/)
const option = z.string().regex(/^(?!-)[^\r\n]*$/)
const positive = z.number().int().positive()
const list = z.array(z.string().min(1))
const defaults = z.strictObject({
  platform: id.describe('默认执行平台，auto 优先使用主会话平台的本机 CLI'),
  fallback: id.nullable().describe('备用平台，null 关闭'),
  timeoutMinutes: positive.max(1440).nullable().optional().describe('单次执行时限，null 或省略表示不限时'),
  capacityRetries: z.number().int().min(0).max(10),
})
const route = z.strictObject({
  platform: id.nullable().optional().describe('执行平台 ID，null 跟随默认'),
  swarmPlatforms: z.array(id).min(1).max(6).optional().describe('Swarm 工作成员按分工顺序轮换的平台'),
  swarmWriters: z.union([z.literal('auto'),z.literal('open'),positive.max(6)]).optional()
    .describe('普通开发作者数，open 自由分工，auto 按工作量选择，数字为固定人数'),
  fallback: z
    .union([id, z.literal(''), z.null()])
    .optional()
    .describe('空字符串继承默认，null 关闭'),
  model: option.optional().describe('模型 ID，留空继承 CLI'),
  effort: option.optional().describe('推理档位，留空继承 CLI'),
})
const scoped = z.union([option, z.strictObject({ platform: id, value: option })]).optional()
const limits = z.strictObject({ limit: positive.optional() })
const codexOptions = limits.extend({ autoApproval: z.boolean().optional() })
const agyOptions = limits.extend({ mode: z.enum(['inherit', 'auto', 'accept-edits']).optional() })
const guards = z.strictObject({
  maxCriteria: positive.nullable().optional(),
  maxFiles: positive.nullable().optional(),
  subagentContextTokens: positive.nullable().optional(),
})
const reminders = z.strictObject({
  stallMinutes: positive.nullable().optional(),
  rethinkAfter: positive.nullable().optional(),
})
const configPath = z.string().min(1).regex(/\.md$/)
const command = z.array(z.array(z.string()).min(1)).optional()
export const projectSchema = z.strictObject({
  version: z.literal(1),
  providers: z.record(id, limits),
  defaults,
  roles: z.record(
    roleName,
    route.extend({ description: z.string().optional(), readOnly: z.boolean().optional() }),
  ),
  documents: z.strictObject({
    handoff: z.union([z.literal('auto'), configPath]),
    handoffDir: z.string().min(1).optional(),
    guide: configPath,
    noteBudgetKiB: positive,
  }),
  guards: guards.extend({ requireModel: z.boolean() }),
  checks: z.strictObject({
    'pre-commit': command,
    'pre-merge-commit': command,
    'pre-push': command,
    'post-merge': command,
  }),
  preferences: reminders
    .extend({
      coordinator: z.string(),
      nativeModel: z.string(),
      base: z.string(),
      handoffReminder: z.boolean(),
      checkUpstream: z.boolean(),
      strictEvidence: z.boolean(),
      autoReview: z.boolean().describe('旧字段，已忽略。仅本机 providers.codex.autoApproval 可授权'),
      crossReview: list,
      independentReview: list,
      confirmTools: list,
      excludeDelivery: list,
    })
    .partial(),
})
export const localSchema = z
  .strictObject({
    defaults: defaults.partial(),
    roles: z.record(roleName, route.extend({ model: scoped, effort: scoped })),
    guards,
    preferences: reminders.extend({ autoReview: z.literal(false).optional() }),
    providers: z
      .object({ agy: agyOptions.optional(), codex: codexOptions.optional() })
      .catchall(limits)
      .refine((obj) => Object.keys(obj).every((k) => id.safeParse(k).success), '无效平台名'),
  })
  .partial()

// Parsed files may omit preferences and timeout. Effective settings have both.
const effective = projectSchema.extend({
  defaults: defaults.extend({ timeoutMinutes: defaults.shape.timeoutMinutes.unwrap() }),
  providers: z.record(id, agyOptions.extend({ autoApproval: codexOptions.shape.autoApproval })),
  preferences: projectSchema.shape.preferences.required().partial({ autoReview: true }),
})
export type Config = z.infer<typeof effective>
export type Stage = keyof Config['checks']
export const stages = projectSchema.shape.checks.keyof().options

export function checkEffective(value: Config) {
  const result = effective.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw Error('配置无效 ' + issue.path.join('.') + ' ' + issue.message)
  }
}

export function jsonSchema(local = false) {
  return (
    JSON.stringify(z.toJSONSchema(local ? localSchema : projectSchema, { target: 'draft-7' }), null, 2) + '\n'
  )
}
export function checkYaml(value: unknown, local = false) {
  const result = (local ? localSchema : projectSchema).safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    throw Error((local ? 'local.yaml' : 'config.yaml') + ' ' + issue.path.join('.') + ' ' + issue.message)
  }
}
