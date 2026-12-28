import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { swarmBinary } from '../dist/workspace.js'
import { sandbox } from './helpers.mjs'

// Answers each role with a valid receipt, so the real scheduler, daemon and
// journal run end to end without a model.
const member = `
const name = process.env.AGENT_WORKFLOW_SWARM_MEMBER
console.log(JSON.stringify(name === 'coordinator'
  ? { workers: [{ name: 'reader', task: '阅读 a.txt 并说明内容' }, { name: 'tester', task: '查找测试命令' }] }
  : { message: '@' + name + ' 已核对 a.txt，内容为 x', to: [], blocked: false, intent: 'info', replyTo: null }))
`

test('Codex 主会话用 Swarm 完成一次只读协作', {
  skip: existsSync(swarmBinary) ? false : '缺少 Swarm 引擎，先运行 npm run build:swarm',
}, async (t) => {
  const box = await sandbox(t, { claude: member })
  assert.equal((await box.cli(['init', '--host', 'codex'])).code, 0)
  const result = await box.cli(['delegate', '说明 a.txt 的内容', '--host', 'codex', '--platform', 'claude'])
  assert.equal(result.code, 0, result.all)
  assert.equal(box.claudeStarted(), true)
  assert.match(result.out, /@?reader/)
  assert.match(result.out, /已核对 a\.txt/)
  assert.equal(box.read('a.txt'), 'x\n')
})
