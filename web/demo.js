// Demo data never leaves this tab. The same exchanges drive the scene and the transcript.
export const demoTeam = [
  ['coordinator', 'gpt', 'review', '协调订单导出的开发与验收'],
  ['frontend', 'claude', 'write', '为导出面板接入任务进度', 'ExportPanel.jsx'],
  ['backend', 'deepseek', 'run', '实现异步接口与重试去重', 'exports.ts'],
  ['tests', 'gemini', 'test', '验证空订单与重复提交', 'exports.test.ts'],
  ['verifier', 'qwen', 'waiting', '比对订单明细和导出文件'],
  ['performance', 'grok', 'test', '压测十万条订单', 'benchmark.ts'],
  ['docs', 'kimi', 'read', '整理接口与超时重试说明', 'exports.md'],
  ['review', 'glm', 'review', '复核接口与边界条件'],
].map(([name, model, activity, task, file]) => ({
  name,
  model,
  activity,
  task,
  file,
  files: file ? [file] : [],
  state: activity === 'waiting' ? 'waiting' : 'active',
  events: [],
  provider: '',
}))

export const scenes = [
  [
    ['coordinator', 'frontend', '派发', '导出面板交给你，记得显示排队进度。'],
    ['coordinator', 'backend', '派发', '接口按任务编号返回进度。'],
    ['coordinator', 'performance', '派发', '请压测十万条订单的导出时间。'],
  ],
  [
    ['review', 'tests', '发信', '我整理了边界用例，先测空订单。'],
    ['backend', 'frontend', '领取', '接口已就绪，用 jobId 查询进度。'],
  ],
  [
    ['tests', 'review', '回传', '空订单和重复提交都测过了。'],
    ['coordinator', 'docs', '派发', '补一下超时重试的说明。'],
  ],
  [
    ['backend', 'docs', '讨论', '超时重试使用原幂等键。'],
    ['docs', 'frontend', '讨论', '重试时沿用第一次的请求编号。'],
  ],
  [
    ['frontend', 'backend', '发信', '进度条已接入，重试沿用原请求。'],
    ['review', 'verifier', '验收', '测试通过，麻烦核对导出文件。'],
  ],
  [
    ['performance', 'coordinator', '回传', '十万条订单导出耗时 18 秒。'],
    ['docs', 'backend', '发信', '接口文档已更新，重试规则也写好了。'],
  ],
  [
    ['verifier', 'review', '通过', '文件内容和订单明细一致。'],
    ['frontend', 'coordinator', '回传', '导出面板联调完成。'],
  ],
  [['review', 'coordinator', '通过', '导出流程已通过验收。']],
].map((batch) => batch.map(([from, to, label, message]) => ({ from, to, label, message })))

export function appendDemoPost(posts, { from, to, message, label }) {
  const seq = (posts.at(-1)?.seq ?? 0) + 1
  const previous = posts.filter((post) => post.message !== message)
  const replyTo = previous.findLast((p) => p.from === to && p.to.includes(from))?.seq
  return [
    ...previous,
    {
      seq,
      from,
      to: [to],
      message,
      replyTo,
      time: new Date().toISOString(),
      intent:
        label === '派发'
          ? 'assign'
          : label === '验收'
            ? 'review'
            : label === '回传'
              ? 'handoff'
              : 'info',
    },
  ]
}
export const initialPosts = [
  { from: 'coordinator', to: 'frontend', message: '这次要支持大批量订单导出。' },
  { from: 'backend', to: 'docs', message: '我先整理接口和重试规则。' },
  { from: 'performance', to: 'tests', message: '压测数据已经准备好了。' },
  { from: 'verifier', to: 'review', message: '我来核对导出文件和订单明细。' },
].reduce(appendDemoPost, [])
