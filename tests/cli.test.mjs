import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { parallel, root, sandbox } from './helpers.mjs'

describe('命令行', parallel, () => {
  test('未接入的项目提示先运行 init', async (t) => {
    const box = await sandbox(t)
    for (const args of [['doctor'], ['ensure'], ['config', 'show']]) {
      const { code, err } = await box.cli(args)
      assert.equal(code, 1)
      assert.match(err, /尚未接入.*init --host/, args.join(' '))
      assert.doesNotMatch(err, /ENOENT/)
    }
  })

  test('未知命令不会误报为配置问题', async (t) => {
    const { code, err } = await (await sandbox(t)).cli(['nonsense'])
    assert.equal(code, 1)
    assert.match(err, /未知命令/)
  })

  test('不在 Git 项目中时说明原因', async (t) => {
    const { code, err } = await (await sandbox(t, { git: false })).cli(['doctor'])
    assert.equal(code, 1)
    assert.match(err, /不在 Git 项目中/)
    assert.doesNotMatch(err, /Command failed/)
  })

  test('缺少 Git 时说明原因', async (t) => {
    const { code, err } = await (await sandbox(t)).cli(['doctor'], { PATH: '' })
    assert.equal(code, 1)
    assert.match(err, /未找到 Git/)
  })

  test('接入后卸载会还原 AGENTS.md 与平台配置', async (t) => {
    const box = await sandbox(t)
    box.write('AGENTS.md', '# 自有说明\n')
    box.write('.claude/settings.json', JSON.stringify({ model: 'sonnet' }, null, 2) + '\n')
    assert.equal((await box.cli(['init', '--host', 'claude'])).code, 0)
    assert.match(box.read('AGENTS.md'), /agent-workflow:start/)
    const removed = await box.cli(['uninstall'])
    assert.equal(removed.code, 0, removed.all)
    assert.equal(box.read('AGENTS.md').trim(), '# 自有说明')
    assert.deepEqual(JSON.parse(box.read('.claude/settings.json')), { model: 'sonnet' })
  })

  test('Comet 随包提供且版本与依赖一致', async (t) => {
    const wanted = JSON.parse(readFileSync(root + '/package.json', 'utf8')).dependencies['@rpamis/comet']
    const { code, out } = await (await sandbox(t)).cli(['comet', '--version'])
    assert.equal(code, 0)
    assert.equal(out.trim(), wanted)
  })
})
