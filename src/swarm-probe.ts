import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { file, save } from './workspace.js'
import { intactScripts, proofWrapper } from './swarm-channel.js'
import { z } from 'zod'

export const integerTarget = z.strictObject({
  module: z.string().min(1),
  member: z.string().min(1).optional(),
  paths: z.array(z.string().refine(p => !/[\p{C}\p{Zl}\p{Zp}]/u.test(p) &&
    (p === '' || p.split('.').every(k => k.trim() && !/[\[\]*]/.test(k))))).min(1).max(32),
})
export type IntegerTarget = z.infer<typeof integerTarget>

// Private retry data is a legacy single case or one ordered invocation
// prefix. Only kind and the within-invocation index may go on the board.
export type ProbeDiagnostic = { kind: string; index?: number; sample?: unknown }

// This function becomes a standalone CJS file. Only the platform's read-only
// verifier runs it. Neither the daemon nor the adapter loads project code.
async function runProbe(
  root: string, modules: string[], tokens: string[], replayJSON: string, targets: IntegerTarget[], offset = 0,
) {
  const assert: typeof import('node:assert/strict') = require('node:assert/strict')
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const { createHash } = require('node:crypto') as typeof import('node:crypto')
  const { createRequire } = require('node:module') as typeof import('node:module')
  const { isDeepStrictEqual } = require('node:util') as typeof import('node:util')
  // Candidate modules have no use for the reviewer's private channels,
  // even when this script is invoked directly without a relay.
  for (const key of ['AGENT_WORKFLOW_SWARM_URL', 'AGENT_WORKFLOW_PROOF_URL', 'AGENT_WORKFLOW_CHECK_URL'])
    delete process.env[key]
  const loadCandidate = createRequire(path.join(root, 'boundary.cjs'))
  const prefix: string[] = []
  let kind = 'context', index = 0
  try {
    assert.equal(fs.realpathSync(process.cwd()), root)
    kind = 'format'
    assert.equal(process.argv.length, 3)
    const arg = process.argv[2]
    assert.ok(Buffer.byteLength(arg) <= 65536, '断言参数超过 65536 字节')
    const retry = arg === '--replay'
    type Spec = { module: string; member?: string; args: unknown[] }
    const groups: (Spec | Spec[])[] = JSON.parse(replayJSON)
    assert.ok(groups.length <= 16 && groups.every(group =>
      (!Array.isArray(group) || (group.length > 0 && group.length <= 16)) &&
      Buffer.byteLength(JSON.stringify(group)) <= 32768), '历史失败序列无效或超限')
    const covered = new Set<string>()
    if (retry && groups.length > 1) {
      // Each original invocation had its own CJS cache and process state.
      // A single external --replay receipt covers all groups. Use stdin so
      // archived data never needs shell escaping or a second argv limit.
      const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
      const deadline = Date.now() + 55000
      for (const group of groups) {
        const params = [root, modules, tokens, JSON.stringify([group]), targets, offset]
        const timeout = deadline - Date.now()
        if (timeout <= 0) throw Error('重放超时')
        const child = spawnSync(process.execPath, ['-', '--replay'], {
          input: "'use strict'\n;(" + runProbe.toString() + ')(...' + JSON.stringify(params) + ')\n',
          shell: false, windowsHide: true, encoding: 'utf8', maxBuffer: 131072, timeout, killSignal: 'SIGKILL',
        })
        const lines = child.stdout?.split(/\r?\n/) ?? []
        if (child.error || child.status !== 0 || child.signal || !lines.includes(tokens[1])) {
          process.stderr.write(child.stderr || '未取得完整重放凭据\n')
          process.exitCode = 1
          return
        }
        if (tokens[3]) for (const line of lines) if (line.startsWith(tokens[3] + ' '))
          for (const id of line.slice(tokens[3].length + 1).split(',')) covered.add(id)
        offset += Array.isArray(group) ? group.length : 1
      }
      process.stdout.write(tokens[1] + '\n')
      if (covered.size) process.stdout.write(tokens[3] + ' ' + [...covered].join(',') + '\n')
      return
    }
    const prior = groups.flat()
    // One explicitly tagged JSON argument. Transport decoding never repairs
    // malformed JSON or turns an encoded value into the replay directive.
    const input = retry ? prior : JSON.parse(arg.startsWith('uri:') ? decodeURIComponent(arg.slice(4)) : arg)
    const cases = Array.isArray(input) ? input : [input]
    assert.ok(cases.length > 0 && cases.length <= 16)
    // Compare the actual input before project code can mutate its arguments.
    // Reordering object keys, changing an expectation or adding unused fields
    // does not produce a new input. Still execute every assertion in the batch.
    const fresh = retry || cases.some(spec => !prior.some(old =>
      old.module === spec?.module && old.member === spec?.member && isDeepStrictEqual(old.args, spec?.args)))
    for (const spec of cases) {
      ++index
      kind = 'format'
      const { module: name, args, expect, member, pure, keys: resultKeys } = spec
      // An exception receipt requires the isolated native protocol. Never
      // reinterpret its expectation as ordinary return data on a legacy run.
      assert.ok(!Object.hasOwn(spec,'raises'))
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
      const original = JSON.stringify(spec)
      assert.ok(isDeepStrictEqual(JSON.parse(original), spec), '输入或预期无法无损重放')
      kind = 'module'
      assert.ok(modules.includes(name))
      const modulePath = path.resolve(root, name)
      assert.equal(fs.realpathSync(modulePath), modulePath)
      assert.ok(fs.statSync(modulePath).isFile())
      // Snapshot each call before project code can mutate its arguments.
      // Do not retain the unexecuted suffix, even if the input was an array.
      prefix.push(original)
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
      throw Error('只有历史失败输入。独立断言须包含至少一个新的模块、导出函数或实参组合。')
    }
    process.stdout.write(tokens[retry ? 1 : 0] + '\n')
    if (covered.size) process.stdout.write(tokens[3] + ' ' + [...covered].join(',') + '\n')
  } catch (error) {
    // Only the verifier gets the bounded diff. The adapter forwards only
    // the recognized category and ordinal from the separate marker line.
    const body = prefix.length > 1 ? '[' + prefix.join(',') + ']' : prefix[0]
    const capture = body && prefix.length === index && ['runtime', 'missing', 'mismatch'].includes(kind)
    const digest = capture ? createHash('sha256').update(body).digest('hex') : '-'
    const ordinal = index ? offset + index : 0
    process.stderr.write('\n' + tokens[2] + ' ' + kind + ' ' + ordinal + ' ' + digest + '\n')
    // Shell launchers can quote, expand or truncate the displayed argv.
    // Keep a bounded copy of the full failing prefix in the private
    // process stream. It must never become a public work event.
    if (capture && Buffer.byteLength(body) <= 32768)
      process.stderr.write(tokens[2] + ':case ' + Buffer.from(body).toString('base64url') + '\n')
    if (error instanceof Error) process.stderr.write(error.message.slice(0, 1200) + '\n')
    process.exitCode = 1
  }
}

// Shell escaping differs across platforms. Only use a decoded JSON case if it
// exactly matches the fingerprint from the failed process. Never execute argv.
function failedSample(arg: string, index: number, digest: string, packet?: string) {
  function verified(body: string) {
    if (Buffer.byteLength(body) > 32768 || createHash('sha256').update(body).digest('hex') !== digest) return
    const sample = JSON.parse(body)
    const prefix = Array.isArray(sample) ? sample : [sample]
    if (prefix.length === index && prefix.every(s => s && typeof s === 'object' && !Array.isArray(s)))
      return sample
  }
  if (packet !== undefined) {
    if (packet.length > 43691 || !/^[a-zA-Z0-9_-]+$/.test(packet)) return
    const bytes = Buffer.from(packet, 'base64url')
    if (bytes.toString('base64url') !== packet) return
    try { return verified(bytes.toString('utf8')) } catch { return }
  }
  if (!arg || Buffer.byteLength(arg) > 65538) return
  const candidates = [arg]
  const inner = arg.slice(1, -1)
  if (arg.startsWith("'") && arg.endsWith("'"))
    candidates.push(inner, inner.replaceAll("''", "'"), inner.replaceAll("'\\''", "'"))
  if (arg.startsWith('"') && arg.endsWith('"'))
    candidates.push(inner, inner.replaceAll('`"', '"'), inner.replaceAll('""', '"'))
  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw.startsWith('uri:') ? decodeURIComponent(raw.slice(4)) : raw)
      const decoded = typeof parsed === 'string' ? JSON.parse(parsed) : parsed
      const prefix = (Array.isArray(decoded) ? decoded : [decoded]).slice(0, index)
      const sample = verified(JSON.stringify(index === 1 ? prefix[0] : prefix))
      if (sample) return sample
    } catch { /* Ambiguous or non-JSON arguments cannot be replayed. */ }
  }
}

export function probeGuide(exact: boolean, relay = false, native?: string, python = false, derive = false) {
  if (python && native) return native +
    'module 为已交付的 .py 文件相对路径，member 必填公开顶层函数名，args 为位置参数数组。expect 按点路径严格断言 JSON 值，空键为完整返回。列表可按数字下标或 length 检查。' +
    (derive ? '在 derive_cases 中直接写 Python 元组和 10.0 等浮点值。' : '') +
    'JSON 用 tupleArgs 标出 args 中需转为元组的下标（从 0 起严格递增）。不支持嵌套元组。' +
    '整数值浮点实参如 10.0 在 JSON 中须用 floatArgs 指定相对 args 的 JSON Pointer（去重升序，如 ["/2/0/end"]）。' +
    '沙箱要求 JSON 字符串可无损编码为 UTF-8，含代理码点的 Python 字符串不能作为期望或返回值。不可按宿主字符串长度推断 Python 码点数。' +
    '超出安全范围的整数须逐叶用 {"$int":"十进制"}，可嵌套在完整数组或对象中。可选 keys 为全部顶层键。pure:true 验证输入未改且副本重跑一致。' +
    '例 {"module":"service.py","member":"run","args":[{}],"expect":{"count":0}}。预期抛出内置异常时加 raises:true 并用 expect:{"":"ValueError"}。' +
    '同进程按原顺序实测，每批 1 至 16 例、最多 32 KiB。失败不能用后续成功抵消，按序号定向退回或报告受阻，勿复述内部路径或标记。'
  return (exact ? '覆盖各精确整数入口全部 paths，各入口至少一个所列字段以合法输入实测 Number 不可精确表示的最终整数。' +
    '预期从安全原始输入用 BigInt 独立运算，禁心算、转 Number 或取实现值。序列化前逐叶查全部 expect，含未列字段和嵌套项。' +
    '绝对值超过 9007199254740991 一律从原始 BigInt 传十进制字符串，即使偶数恰能表示。发现非安全整数 Number 必须重算，禁直接转串。' : '') +
    (relay ? '本次命令将通过本轮本机通道回传执行凭据，须在原只读权限下运行，通道或权限不可用则报告受阻。' : '') +
    (native ?? '独立边界断言须在项目根目录单独执行所给命令，仅替换 JSON 为自拟反例。') +
    (native ? 'module 为交付可直接加载的 JS 或 TS 模块相对路径，' : 'module 为交付的 .cjs 相对路径，') +
    '命名导出加 member，args 为实参数组。expect 按点路径严格断言，空键指完整返回。安全 Number 填数字，BigInt 逐叶填十进制字符串，含 BigInt 的数组或对象须拆为长度和点路径如 rows.0.total，不可整包比较。' +
    '选填 keys 校验全部顶层键。输入可冻结且返回可克隆普通数据的纯函数可加 pure:true，同验输入未改、深冻副本重跑、结果深等且前次结果未改。' +
    (native ? '例 {"module":"module.cjs","args":[[]],"expect":{"count":0}}。可选 raises:"throw"（同步抛出）或 "reject"（Promise 拒绝），仅用 expect:{"":"RangeError"} 指定内置错误类型。' :
    "工具支持 JS 时，用 'uri:'+encodeURIComponent(JSON.stringify(cases)).replaceAll(\"'\",'%27') 替换示例单引号内的 JSON，单引号保留。否则沿用原始 JSON。直接执行该条 node 命令，勿预转义双引号、加 --% 或包装命令。重放参数不变。") +
    '同进程用例合成 JSON 数组（≤16例，原始 JSON ≤32 KiB，编码后参数 ≤64 KiB），超长或需隔离分批。失败按类别和序号报受阻或定向退回，成功不抵消。勿复述内部路径或标记。\n'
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
  const body = "'use strict'\n;(" + runProbe.toString() + ')(...' + JSON.stringify(params) + ')\n'
  const files = new Map([[inner, body]])
  if (relay) files.set(script, proofWrapper(inner))
  const close = () => { for (const key of files.keys()) fs.rmSync(key, { force: true }) }
  try { for (const [key, value] of files) save(key, value) }
  catch (error) { close(); throw error }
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
  const marker = new RegExp('^' + failure + ' (context|format|expectation|module|runtime|missing|mismatch) (\\d{1,3}) (-|[a-f0-9]{64})$')
  const example = run + '\'{"module":"module.cjs","args":[[]],"expect":{"count":0}}\''
  return {
    script,
    example,
    instruction: probeGuide(!!exact, relay) + example +
      (replay.length ? '\n首批单独执行以下命令原样重放全部 ' + replay.length +
        ' 组失败用例，可与互不依赖的查阅及必验命令并行。另行用上面脚本执行新断言，每批至少一个不同于历史失败序列中所有输入的组合（模块、导出函数或实参不同），仅换预期无效。\n' +
        run + '--replay' : ''),
    matches(command: string) {
      return argument(command) !== undefined
    },
    completed(ok: boolean, output: unknown, command?: string, relayReplay?: boolean) {
      if (!intactScripts(files)) {
        record(false)
        failed?.({ kind: 'integrity' })
        return false
      }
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
        let index = Number(match?.[2])
        const diag: ProbeDiagnostic = { kind: match?.[1] ?? (ok ? 'receipt' : 'command') }
        if (retry && index > 0) {
          // Map the private ordinal back to its original process. If this
          // attempt failed earlier, keep the entire previous regression.
          for (const group of replay) {
            const length = Array.isArray(group) ? group.length : 1
            if (index <= length) {
              diag.index = index
              diag.sample = group
              break
            }
            index -= length
          }
        } else if (index > 0 && index <= 16) {
          diag.index = index
          if (arg !== undefined && match && ['runtime', 'missing', 'mismatch'].includes(diag.kind))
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
    close,
  }
}
