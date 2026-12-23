import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { file, save } from './workspace.js'
import { proofWrapper } from './swarm-channel.js'
import { z } from 'zod'

export const integerTarget = z.strictObject({
  module: z.string().min(1),
  member: z.string().min(1).optional(),
  paths: z.array(z.string().refine(p => !/[\p{C}\p{Zl}\p{Zp}]/u.test(p) &&
    (p === '' || p.split('.').every(k => k.trim() && !/[\[\]*]/.test(k))))).min(1).max(32),
})
type IntegerTarget = z.infer<typeof integerTarget>

// sample is private retry data. Only kind and index may go on the board.
export type ProbeDiagnostic = { kind: string; index?: number; sample?: unknown }

// This function becomes a standalone CJS file. Only the platform's read-only
// verifier runs it. Neither the daemon nor the adapter loads project code.
async function runProbe(root: string, modules: string[], tokens: string[], replayJSON: string, targets: IntegerTarget[]) {
  const assert: typeof import('node:assert/strict') = require('node:assert/strict')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const { createHash } = require('node:crypto') as typeof import('node:crypto')
  const { createRequire } = require('node:module') as typeof import('node:module')
  const { isDeepStrictEqual } = require('node:util') as typeof import('node:util')
  const loadCandidate = createRequire(path.join(root, 'boundary.cjs'))
  let kind = 'context', index = 0, digest = '-', original = ''
  try {
    assert.equal(fs.realpathSync(process.cwd()), root)
    kind = 'format'
    assert.equal(process.argv.length, 3)
    const retry = process.argv[2] === '--replay'
    const prior: { module: string; member?: string; args: unknown[] }[] = JSON.parse(replayJSON)
    const input = retry ? prior : JSON.parse(process.argv[2])
    const cases = Array.isArray(input) ? input : [input]
    assert.ok(cases.length > 0 && cases.length <= 16)
    const covered = new Set<string>()
    // Compare the actual input before project code can mutate its arguments.
    // Reordering object keys, changing an expectation or adding unused fields
    // does not produce a new input. Still execute every assertion in the batch.
    const fresh = retry || cases.some(spec => !prior.some(old =>
      old.module === spec?.module && old.member === spec?.member && isDeepStrictEqual(old.args, spec?.args)))
    for (const spec of cases) {
      ++index
      digest = '-'
      original = ''
      kind = 'format'
      const { module: name, args, expect, member, pure, keys: resultKeys } = spec
      assert.ok(Array.isArray(args))
      assert.ok(pure === undefined || typeof pure === 'boolean')
      assert.ok(resultKeys === undefined ||
        (Array.isArray(resultKeys) && resultKeys.every(k => typeof k === 'string') &&
          new Set(resultKeys).size === resultKeys.length))
      kind = 'expectation'
      assert.ok(expect && typeof expect === 'object' && !Array.isArray(expect))
      const keys = Object.keys(expect)
      assert.ok(keys.length > 0 && keys.length <= 32)
      // A JSON number may have lost a digit before reaching this process.
      // Only the opt-in exact-integer contract requires decimal expectations.
      if (tokens[3]) {
        const pending: unknown[] = Object.values(expect)
        while (pending.length) {
          const item = pending.pop()
          if (typeof item === 'number')
            assert.ok(Number.isFinite(item) && (!Number.isInteger(item) || Number.isSafeInteger(item)),
              'expect 中所有非安全整数（含恰好能表示的偶数）须从原始输入用 BigInt 重算后逐叶传十进制字符串，禁止转换已舍入的 Number')
          else if (item && typeof item === 'object')
            for (const child of Object.values(item)) pending.push(child)
        }
      }
      // Replay persists JSON, so the exact value handed to user code must
      // survive that round trip. In particular -0 and Infinity do not.
      kind = 'format'
      original = JSON.stringify(spec)
      assert.ok(isDeepStrictEqual(JSON.parse(original), spec), '输入或预期无法无损重放')
      kind = 'module'
      assert.ok(modules.includes(name))
      const modulePath = path.resolve(root, name)
      assert.equal(fs.realpathSync(modulePath), modulePath)
      assert.ok(fs.statSync(modulePath).isFile())
      // Bind the failure to the actual parsed input before project code can mutate it.
      digest = createHash('sha256').update(original).digest('hex')
      kind = 'runtime'
      const api = loadCandidate(modulePath)
      if (member !== undefined) {
        kind = 'module'
        assert.ok(typeof member === 'string' && Object.hasOwn(api, member))
      }
      kind = 'runtime'
      const call = (input: unknown[]) => member === undefined ? api(...input) : api[member](...input)
      const actual = await call(args)
      // Optional for deterministic, independent calls returning plain data.
      // Check the ordinary input first: freezing alone can hide a silent write.
      if (pure) {
        kind = 'mismatch'
        const copy = JSON.parse(original).args
        assert.deepStrictEqual(args, copy, '调用修改了输入')
        const priorResult = structuredClone(actual)
        // Parsed JSON is acyclic and has no accessors.
        const todo = [copy]
        while (todo.length) {
          const next = todo.pop()
          if (next && typeof next === 'object') {
            Object.freeze(next)
            for (const child of Object.values(next)) todo.push(child)
          }
        }
        kind = 'runtime'
        const repeated = await call(copy)
        kind = 'mismatch'
        assert.deepStrictEqual(repeated, priorResult, '深冻结输入的重复调用结果不一致')
        assert.deepStrictEqual(actual, priorResult, '重复调用改变了前次结果')
        assert.deepStrictEqual(args, copy, '重复调用改变了前次输入')
      }
      if (resultKeys) {
        kind = 'mismatch'
        assert.ok(actual !== null && typeof actual === 'object')
        assert.deepStrictEqual(Object.keys(actual).sort(), [...resultKeys].sort(), '返回字段集合不符')
      }
      for (const key of keys) {
        let value = actual
        kind = 'missing'
        for (const part of key === '' ? [] : key.split('.')) {
          assert.ok(value != null && Object.hasOwn(value, part), 'missing ' + key)
          value = value[part]
        }
        kind = 'mismatch'
        const wanted = expect[key]
        const fields: [number, number][] = []
        targets.forEach((target, i) => {
          const j = target.paths.indexOf(key)
          if (j !== -1 && target.module === name && target.member === member) fields.push([i,j])
        })
        // Decimal expectations for unsafe integers also work for a Number
        // that happens to be exact. Never round the expectation to compare.
        const actualLeaf = typeof value === 'bigint' ? value.toString() :
          fields.length && Number.isInteger(value) && !Number.isSafeInteger(value) ? BigInt(value).toString() : value
        assert.deepStrictEqual(actualLeaf, wanted)
        if (fields.length) {
          assert.ok(Number.isSafeInteger(wanted) || (typeof wanted === 'string' && /^(?:0|-?[1-9]\d*)$/.test(wanted)),
            '声明的精确整数字段须逐叶断言整数')
          const n = Number(wanted)
          const beyond = !Number.isFinite(n) || BigInt(n) !== BigInt(wanted)
          for (const [i,j] of fields) {
            covered.add(i + ':' + j)
            if (beyond) covered.add(String(i))
          }
        }
      }
    }
    if (!fresh) {
      kind = 'format'
      index = 0
      digest = '-'
      throw Error('只有历史失败输入。独立断言须包含至少一个新的模块、导出函数或实参组合。')
    }
    process.stdout.write(tokens[retry ? 1 : 0] + '\n')
    if (covered.size) process.stdout.write(tokens[3] + ' ' + [...covered].join(',') + '\n')
  } catch (error) {
    // Only the verifier gets the bounded diff. The adapter forwards only
    // the recognized category and ordinal from the separate marker line.
    process.stderr.write('\n' + tokens[2] + ' ' + kind + ' ' + index + ' ' + digest + '\n')
    // Shell launchers can quote, expand or truncate the displayed argv.
    // Keep a bounded copy of exactly the parsed failing case in the private
    // process stream. It must never become a public work event.
    if (original && Buffer.byteLength(original) <= 32768 && ['runtime', 'missing', 'mismatch'].includes(kind))
      process.stderr.write(tokens[2] + ':case ' + Buffer.from(original).toString('base64url') + '\n')
    if (error instanceof Error) process.stderr.write(error.message.slice(0, 1200) + '\n')
    process.exitCode = 1
  }
}

// Shell escaping differs across platforms. Only use a decoded JSON case if it
// exactly matches the fingerprint from the failed process. Never execute argv.
function failedSample(arg: string, index: number, digest: string, packet?: string) {
  if (packet) {
    if (packet.length > 43691 || !/^[a-zA-Z0-9_-]+$/.test(packet)) return
    const raw = Buffer.from(packet, 'base64url').toString('utf8')
    if (createHash('sha256').update(raw).digest('hex') !== digest) return
    try { return JSON.parse(raw) } catch { return }
  }
  if (!arg || arg.length > 32768) return
  const candidates = [arg]
  const inner = arg.slice(1, -1)
  if (arg.startsWith("'") && arg.endsWith("'"))
    candidates.push(inner, inner.replaceAll("''", "'"), inner.replaceAll("'\\''", "'"))
  if (arg.startsWith('"') && arg.endsWith('"'))
    candidates.push(inner, inner.replaceAll('`"', '"'), inner.replaceAll('""', '"'))
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw)
      const decoded = typeof parsed === 'string' ? JSON.parse(parsed) : parsed
      const spec = (Array.isArray(decoded) ? decoded : [decoded])[index - 1]
      if (spec && createHash('sha256').update(JSON.stringify(spec)).digest('hex') === digest) return spec
    } catch { /* Ambiguous or non-JSON arguments cannot be replayed. */ }
  }
}

export function probeGuide(exact: boolean, relay = false) {
  return (exact ? '覆盖各精确整数入口全部 paths，各入口至少一个所列字段以合法输入实测 Number 不可精确表示的最终整数。' +
    '预期从安全原始输入用 BigInt 独立运算，禁心算、转 Number 或取实现值。序列化前逐叶查全部 expect，含未列字段和嵌套项。' +
    '绝对值超过 9007199254740991 一律从原始 BigInt 传十进制字符串，即使偶数恰能表示。发现非安全整数 Number 必须重算，禁直接转串。' : '') +
    (relay ? '本次命令将通过本轮本机通道回传执行凭据，须在原只读权限下运行，通道或权限不可用则报告受阻。' : '') +
    '独立边界断言须在项目根目录单独执行所给命令，仅替换 JSON 为自拟反例。module 为交付的 .cjs 相对路径，命名导出加 member，args 为实参数组。expect 按点路径严格断言，空键指完整返回。安全 Number 填数字，BigInt 逐叶填十进制字符串，含 BigInt 的数组或对象须拆为长度和点路径如 rows.0.total，不可整包比较。' +
    '选填 keys 校验全部顶层键。输入可冻结且返回可克隆普通数据的纯函数可加 pure:true，同验输入未改、深冻副本重跑、结果深等且前次结果未改。' +
    '同进程用例合成 JSON 数组（≤16例），超长或需隔离分批。失败按类别和序号报受阻或定向退回，成功不抵消。勿复述内部路径或标记。\n'
}

export function prepareProbe(
  dir: string, root: string, allowed: string[], record: (ok: boolean) => void,
  failed?: (diagnostic: ProbeDiagnostic) => void, replay: unknown[] = [], targets: IntegerTarget[] = [], relay = false,
) {
  const nonce = 'checked-' + randomUUID()
  const rerun = 'replayed-' + randomUUID()
  const failure = 'failed-' + randomUUID()
  const exact = targets.length ? 'exact-' + randomUUID() : ''
  const missing = new Map<string,string>()
  targets.forEach(({module,member,paths},i) => {
    const entry = module + (member ? '#' + member : '')
    missing.set(String(i),entry + ' 的不可表示整数')
    paths.forEach((key,j) => missing.set(i + ':' + j,entry + ' ' + (key || '整个返回值')))
  })
  function recognize(lines: string[]) {
    if (exact) for (const line of lines) if (line.startsWith(exact + ' '))
      for (const id of line.slice(exact.length + 1).split(',')) missing.delete(id)
  }
  const script = file(dir, 'boundary-' + randomUUID() + '.cjs')
  const inner = relay ? file(dir, 'assert-' + randomUUID() + '.cjs') : script
  const modules = allowed.filter((name) => name.endsWith('.cjs') && fs.existsSync(file(root, name)))
  const params = [fs.realpathSync(root), modules, [nonce, rerun, failure, exact], JSON.stringify(replay), targets]
  save(inner, "'use strict'\n;(" + runProbe.toString() + ')(...' + JSON.stringify(params) + ')\n')
  if (relay) {
    try { save(script, proofWrapper(inner)) }
    catch (error) { fs.rmSync(inner, { force: true }); throw error }
  }
  const name = script.replaceAll('\\', '/')
  const quoted = "'" + name.replaceAll("'", "''") + "'"
  const run = 'node ' + quoted + ' '
  let replayed = !replay.length
  function argument(command: string) {
    const cmd = command.replace(/^node\.exe /i, 'node ')
    for (const p of [quoted, '"' + name + '"', name]) {
      const prefix = 'node ' + p + ' '
      if (cmd.slice(0, prefix.length).replaceAll('\\', '/') === prefix)
        return cmd.slice(prefix.length).trim()
    }
    return undefined
  }
  const marker = new RegExp('^' + failure + ' (context|format|expectation|module|runtime|missing|mismatch) (\\d{1,2}) (-|[a-f0-9]{64})$')
  const example = run + '\'{"module":"module.cjs","args":[[]],"expect":{"count":0}}\''
  return {
    example,
    instruction: probeGuide(!!exact, relay) + example +
      (replay.length ? '\n首批单独执行以下命令原样重放全部 ' + replay.length +
        ' 个失败用例，可与互不依赖的查阅及必验命令并行。另行用上面脚本执行新断言，每批至少一个不同于历史失败用例的输入（模块、导出函数或实参不同），仅换预期无效。\n' +
        run + '--replay' : ''),
    matches(command: string) {
      return argument(command) !== undefined
    },
    completed(ok: boolean, output: unknown, command?: string, relayReplay?: boolean) {
      const lines = typeof output === 'string' ? output.split(/\r?\n/) : []
      const arg = relayReplay === undefined ? command && argument(command) : relayReplay ? '--replay' : ''
      const retry = arg === '--replay' || arg === "'--replay'" || arg === '"--replay"'
      if (ok && retry && replay.length && lines.includes(rerun)) {
        recognize(lines)
        replayed = true
        return true
      }
      const passed = ok && !retry && lines.includes(nonce)
      if (passed) recognize(lines)
      record(passed)
      if (!passed && failed) {
        const match = lines.find(l => l.startsWith(failure + ' '))?.match(marker)
        const index = Number(match?.[2])
        const diag: ProbeDiagnostic = { kind: match?.[1] ?? (ok ? 'receipt' : 'command') }
        if (index > 0 && index <= 16) {
          diag.index = index
          if (retry && index <= replay.length) diag.sample = replay[index - 1]
          else if (arg !== undefined && match && ['runtime', 'missing', 'mismatch'].includes(diag.kind))
            diag.sample = failedSample(arg, index, match[3],
              lines.find(l => l.startsWith(failure + ':case '))?.slice(failure.length + 6))
        }
        failed(diag)
      }
      return passed
    },
    replayed: () => replayed,
    missingExact: () => missing.size > 0,
    outstanding: () => [...missing.values()],
    exactObserved: () => !!exact && !missing.size,
    close() {
      fs.rmSync(script, { force: true })
      if (relay) fs.rmSync(inner, { force: true })
    },
  }
}
