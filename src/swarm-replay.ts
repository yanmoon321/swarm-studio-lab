import fs from 'node:fs'
import type { Entry } from '../web/protocol.js'
import { file, hash, save, text } from './workspace.js'
import type { ProbeDiagnostic } from './swarm-probe.js'

const labels = new Map(Object.entries({
  format: '参数格式错误', context: '工作目录不符', module: '模块或导出不符',
  expectation: '期望格式错误', runtime: '模块执行异常', missing: '缺少结果字段',
  mismatch: '实际值与预期不符', receipt: '通过凭据缺失', command: '命令未正常完成',
}))

// The journal references data by digest, never by a user-supplied path.
// Do not keep shell commands, process output or entire successful batches.
export function replayCases(dir: string, prior: unknown[] = []) {
  const cases = new Map<string, unknown>()
  let problem = ''
  function add(sample: unknown) {
    const body = JSON.stringify(sample)
    if (!body || body.length > 32768) throw Error('断言用例过长')
    const id = hash(body)
    cases.set(id, sample)
    if (cases.size > 16) throw Error('历史失败用例超过 16 项，需人工核对')
    return { id, body }
  }
  for (const item of prior) add(item)
  return {
    list: () => [...cases.values()],
    assertReady() {
      if (problem) throw Error(problem)
    },
    record(d: ProbeDiagnostic) {
      let note = '独立断言 · ' + (labels.get(d.kind) ?? '无法分类')
      if (d.index) note += ' · 第 ' + d.index + ' 例'
      if (d.sample === undefined && ['runtime', 'missing', 'mismatch'].includes(d.kind)) {
        problem = '未能核对失败输入，不能用新断言替代'
        return note + ' · 用例未保存'
      }
      if (d.sample !== undefined) {
        try {
          const { id, body } = add(d.sample)
          save(file(dir, 'failed-' + id + '.json'), body)
          return note + ' · 复验#' + id
        } catch {
          problem = '无法保留失败用例，需核对原始断言'
          return note + ' · 用例未保存'
        }
      }
      return note
    },
  }
}

export function restoreCases(base: string, rows: Entry[]) {
  const items: unknown[] = []
  const seen = new Set<string>()
  for (const e of rows) {
    if (e.type !== 'work' || e.name !== 'verifier' || e.kind !== 'error' ||
        !e.detail.startsWith('独立断言 · ')) continue
    if (e.detail.endsWith(' · 用例未保存')) throw Error('上轮缺失失败用例，需核对原始断言')
    const id = / · 复验#([a-f0-9]{64})$/.exec(e.detail)?.[1]
    if (!id || seen.has(id)) continue
    if (!/^[0-9a-f-]{36}$/.test(e.run)) throw Error('验收来源无效')
    const target = file(base, e.run + '/failed-' + id + '.json')
    const st = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!st?.isFile() || st.nlink !== 1 || st.size > 131072) throw Error('失败用例缺失或无效')
    const body = text(target)
    if (hash(body) !== id) throw Error('历史失败用例已变化')
    items.push(JSON.parse(body))
    seen.add(id)
  }
  return items
}
