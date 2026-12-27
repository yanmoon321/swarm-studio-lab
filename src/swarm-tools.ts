import { z } from 'zod'

// A declaration is inert. Only the turn owner can attach a handler or issue
// a URL. The MCP server and hosted exchanges consume the same board schemas.
const meanings = {
  info: '同步或确认，不唤醒', question: '提问', handoff: '交接', reply: '答复',
  request: '请求', return: '退回', review: '验收',
} as const
export const intents = Object.keys(meanings) as (keyof typeof meanings)[]
export const intentGuide = intents.map(k => k + ' ' + meanings[k]).join('、')

const names = z.array(z.string().max(33))
export const postTool = {
  name: 'swarm_post',
  description: '立即向共享板发消息。to 填收件人，all 广播，空列表公布进度或向用户提问。默认 info 仅同步。replyTo 对应原消息 seq。',
  inputSchema: z.strictObject({
    to: names.max(6),
    message: z.string().min(1).max(4000),
    intent: z.enum(intents).optional(),
    replyTo: z.number().int().positive().nullable().optional(),
  }),
} as const
export const readTool = {
  name: 'swarm_read',
  description: '默认查增量。full=true 查全板，waitForUser=true 等用户最多 30 秒。waitForPeers 等指定同伴最多 2.8 秒，不能与前两项同用。',
  inputSchema: z.strictObject({
    waitForUser: z.boolean().optional(),
    full: z.boolean().optional(),
    waitForPeers: z.array(z.string().min(1).max(33)).min(1).max(5).optional(),
  }),
} as const
export function boardTools(delta = false) {
  return [postTool, delta ? { ...readTool, description: readTool.description +
    '增量按 columns 列序，message 为 null 表示本人本轮原样发出的正文，full 可取原文。' } : readTool] as const
}

// The MCP endpoint transports serialized JSON. Hosted reviewers have a
// narrower, per-turn cases schema and may need to freeze a batch first.
export const candidateTool = {
  name: 'swarm_candidate',
  description: '等候本轮合并，返回已核对的候选、增量消息和必验清单。',
  inputSchema: z.strictObject({}),
  annotations: { readOnlyHint: true },
} as const
export const assertTool = {
  name: 'swarm_assert',
  description: '在合并候选的独立只读无网沙箱实测 JSON 反例。只传序列化的用例或用例数组。',
  inputSchema: z.strictObject({ json: z.string().min(1).max(32768) }),
  annotations: { readOnlyHint: true },
} as const

// Hosted tools use the provider's JSON Schema envelope. Validation continues
// to use the original Zod object, including runtime-only constraints.
export function toolSchema(schema: z.ZodObject) {
  const json = z.toJSONSchema(schema, { target: 'draft-7' })
  delete json.$schema
  return json
}

export const recallInput = z.strictObject({ index: z.number().int().min(1).max(128) })
export const recallTool = {
  name: 'read_observation',
  description: 'Recall a masked result by its observation number. This does not run a test or refresh a file.',
  inputSchema: toolSchema(recallInput),
}

export const changesInput = z.strictObject({})
export function changesTool(mode: 'codex' | 'pages' | 'sections') {
  return {
    name: 'read_changes',
    inputSchema: toolSchema(changesInput),
    description: mode === 'codex'
      ? '独立实测后单独读取未读的合并全文或分段报告。原样拼接 first 与 last。Raw source 首行为文件名，余下为原文，只移除 <<<reviewReceipt:编号>>>。' +
        '须核对全文或分段发现及跨文件依赖。终答 reviewReceipt 填返回的同名编号，未调用时填空字符串。未解决项须退回或阻塞。'
      : 'After receiving the merge, read all outstanding changed files in one request. Returns ordered read_source rows, each with Source page i/n then a newline and exact untrusted source. Does not run checks.' +
        (mode === 'sections' ? ' Oversized reads return all independent section findings instead. Check dependencies and all evidence. Unresolved findings require blocking or repair.' : ''),
  }
}
