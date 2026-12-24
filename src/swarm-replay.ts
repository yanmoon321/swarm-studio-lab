import fs from 'node:fs'
import type { Entry } from '../web/protocol.js'
import { file, hash, save } from './workspace.js'
import type { ProbeDiagnostic } from './swarm-probe.js'

const labels = new Map(Object.entries({
  format: '参数格式错误', context: '工作目录不符', module: '模块或导出不符',
  expectation: '期望格式错误', runtime: '模块执行异常', missing: '缺少结果字段',
  mismatch: '实际值与预期不符', receipt: '通过凭据缺失', command: '命令未正常完成', integrity: '断言脚本已变化或缺失',
}))

const failures = ['runtime', 'missing', 'mismatch', 'integrity']

function validateGroup(sample: unknown, index?: number) {
  const prefix = Array.isArray(sample) ? sample : [sample]
  // A legacy object cannot reconstruct earlier calls if its journal
  // entry says the failure happened after the first assertion.
  if (!prefix.length || prefix.length > 16 ||
      (index !== undefined && (!Number.isInteger(index) || index < 1 || index > prefix.length)) ||
      !prefix.every(s => s && typeof s.module === 'string' && Array.isArray(s.args) &&
        s.expect && typeof s.expect === 'object' && !Array.isArray(s.expect) && Object.keys(s.expect).length))
    throw Error('历史失败用例缺失完整调用顺序或断言，需核对原始断言')
}

// The journal references data by digest, never by a user-supplied path.
// Do not keep shell commands, process output or entire successful batches.
export function replayCases(dir: string, prior: unknown[] = []) {
  // Deduplicate whole regressions only, never calls inside a process.
  const cases = new Map<string, string>()
  let problem = ''
  function add(sample: unknown, index?: number) {
    validateGroup(sample, index)
    const body = JSON.stringify(sample)
    if (Buffer.byteLength(body) > 32768) throw Error('断言序列过长')
    const id = hash(body)
    if (cases.size >= 16 && !cases.has(id)) throw Error('历史失败用例超过 16 组，需人工核对')
    cases.set(id, body)
    return { id, body }
  }
  for (const item of prior) add(item)
  return {
    list: () => [...cases.values()].map(body => JSON.parse(body)),
    assertReady() {
      if (problem) throw Error(problem)
    },
    record(d: ProbeDiagnostic) {
      let note = '独立断言 · ' + (labels.get(d.kind) ?? '无法分类')
      if (d.index) note += ' · 第 ' + d.index + ' 例'
      if (d.sample === undefined && failures.includes(d.kind)) {
        problem = '未能核对失败输入，不能用新断言替代'
        return note + ' · 用例未保存'
      }
      if (d.sample !== undefined) {
        try {
          const { id, body } = add(d.sample, d.index)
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
  const items = new Map<string, unknown>()
  for (const e of rows) {
    if (e.type !== 'work' || e.name !== 'verifier' || e.kind !== 'error' ||
        !e.detail.startsWith('独立断言 · ')) continue
    if (e.detail.endsWith(' · 用例未保存')) throw Error('上轮缺失失败用例，需核对原始断言')
    const ref = /^独立断言 · [^·\r\n]+?(?: · 第 (\d+) 例)? · 复验#([a-f0-9]{64})$/.exec(e.detail)
    if (!ref) {
      if (e.detail.includes(' · 复验#') || failures.some(k => e.detail.startsWith('独立断言 · ' + labels.get(k))))
        throw Error('上轮缺失失败用例摘要，需核对原始断言')
      continue
    }
    if (!/^[0-9a-f-]{36}$/.test(e.run)) throw Error('验收来源无效')
    const [, ordinal, id] = ref
    const index = ordinal === undefined ? undefined : Number(ordinal)
    if (items.has(id)) {
      validateGroup(items.get(id), index)
      continue
    }
    const target = file(base, e.run + '/failed-' + id + '.json')
    const st = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!st?.isFile() || st.nlink !== 1 || st.size > 32768) throw Error('失败用例缺失或无效')
    const body = fs.readFileSync(target, 'utf8')
    if (hash(body) !== id) throw Error('历史失败用例已变化')
    const sample = JSON.parse(body)
    validateGroup(sample, index)
    items.set(id, sample)
    if (items.size > 16) throw Error('历史失败用例超过 16 组，需人工核对')
  }
  return [...items.values()]
}
