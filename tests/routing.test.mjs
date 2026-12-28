import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { routing } from '../dist/swarm-platform.js'
import { insideClaude } from './helpers.mjs'

const saved = {}
beforeEach(() => { for (const k of Object.keys(insideClaude)) { saved[k] = process.env[k]; process.env[k] = insideClaude[k] } })
afterEach(() => { for (const k of Object.keys(insideClaude)) saved[k] === undefined ? delete process.env[k] : process.env[k] = saved[k] })

const settings = (roles = {}) => ({
  defaults: { platform: 'claude', fallback: null },
  roles: { research: { readOnly: true }, build: {}, review: { readOnly: true }, ...roles },
  guards: {}, providers: {}, preferences: {},
})
const routes = (host, config, platform = []) => routing({ root: '.', state: '.', host }, config, true, { platform })

test('Claude 会话委派给 Codex 时，规划和验收跟随 Codex', () => {
  const r = routes('claude', settings(), ['codex'])
  for (const [name, writer] of [['coordinator', false], ['verifier', false], ['author', true]])
    assert.equal(r.select(name, writer, 0).provider, 'codex', name)
})

test('明确指定由 Claude 验收时不擅自改派，提示使用原生子代理', () => {
  const role = { review: { readOnly: true, platform: 'claude' } }
  assert.throws(() => routes('claude', settings(role), ['codex']).select('verifier', false, 0), /@verifier .*原生 Agent 工具/)
  assert.throws(() => routes('claude', settings(), ['codex', 'verifier=claude']).select('verifier', false, 0), /原生 Agent 工具/)
})

test('混合团队中的 Claude 成员同样交给原生子代理', () => {
  assert.throws(() => routes('claude', settings(), ['codex', 'claude']).select('second', true, 1), /@second .*原生 Agent 工具/)
})

test('Codex 主会话的平台分配不受影响', () => {
  const r = routes('codex', settings(), ['codex'])
  assert.equal(r.select('verifier', false, 0).provider, 'claude')
  assert.equal(r.select('author', true, 0).provider, 'codex')
})
