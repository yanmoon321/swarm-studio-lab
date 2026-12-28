import assert from 'node:assert/strict'
import test from 'node:test'
import { linkChecks, repairOwners } from '../dist/swarm-comet.js'

const items = [{ id: 'A1', text: '保存设置' }, { id: 'A2', text: '拒绝空值' }]
const row = (id, acceptanceIds, extra = {}) =>
  ({ id, method: 'node --test', expected: '保存后读回 dark，空值返回 400', observed: '读回 dark，空值返回 400', passed: true, acceptanceIds, ...extra })

test('返工只派给与退回条目相关的作者', () => {
  const members = [
    { name: 'api', files: ['a.js'], acceptanceIds: ['A1'] },
    { name: 'form', files: ['b.js'], acceptanceIds: ['A2'] },
  ]
  assert.deepEqual(repairOwners(items, ['A2'], members)?.map(m => m.name), ['form'])
})

test('分工记录不完整时不缩小返工范围', () => {
  const only = [{ name: 'api', files: ['a.js'], acceptanceIds: ['A1'] }]
  assert.equal(repairOwners(items, ['A1'], only), undefined, 'A2 无人负责')
  assert.equal(repairOwners(items, ['A9'], only), undefined, '未知条目')
  assert.equal(repairOwners(items, [], only), undefined, '没有退回条目')
})

test('一条实测可以关联多个验收项', () => {
  const reply = { checks: [row('K1', ['A1', 'A2'])] }
  const checks = linkChecks(items, reply, ['设置须可保存且拒绝空值'])
  assert.deepEqual(checks[0].acceptanceIds, ['A1', 'A2'])
})

test('验收依据缺失、未通过或编号无效时拒绝回报', () => {
  const rules = ['设置须可保存且拒绝空值']
  assert.throws(() => linkChecks(items, { checks: [row('K1', ['A1'])] }, rules), /未覆盖/)
  assert.throws(() => linkChecks(items, { checks: [row('K1', ['A1', 'A9'])] }, rules), /编号无效/)
  assert.throws(() => linkChecks(items, { checks: [row('K1', ['A1', 'A2'], { passed: false })] }, rules), /逐条实测/)
})
