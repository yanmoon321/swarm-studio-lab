import { safeMessage } from './swarm-work.js'

// Keep the original spelling of identifiers, expressions and examples in the
// board message. Normalization is for detecting duplicates and secrets only.
function line(value: unknown, limit: number, label: string) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value))
    throw Error(label + ' 须为不含控制符的单行文本')
  const text = value.trim()
  if (!text || text.length > 2 * limit || [...text].length > limit)
    throw Error(label + ' 须为 1 到 ' + limit + ' 字')
  const folded = text.normalize('NFKC')
  if (text.includes('[已隐藏敏感内容]') || safeMessage(text) !== text || safeMessage(folded) !== folded)
    throw Error(label + ' 含疑似凭据')
  return text
}

const key = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').replace(/[.!?。]+$/u, '').trim()

export function constraints(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 6)
    throw Error('共同约束须为包含 1 到 6 条的数组')
  const rules: string[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    const label = '共同约束 K' + (rules.length + 1)
    const text = line(raw, 300, label)
    const fingerprint = key(text)
    if (!fingerprint) throw Error(label + ' 缺少约束内容')
    if (seen.has(fingerprint)) throw Error(label + ' 重复')
    seen.add(fingerprint)
    rules.push(text)
  }
  return rules
}

// Only reject bare verdicts. A concrete observation may be qualitative, a
// literal value or a non-English phrase, and a real check may itself print PASS.
function detail(value: unknown, label: string, limit: number) {
  const text = line(value, limit, label)
  const word = key(text).replace(/[\p{P}\p{S}\s]/gu, '')
  if (
    /^(?:(?:all)?(?:tests?)?pass(?:ed)?|ok(?:ay)?|success(?:ful)?|done|verified|asexpected|looks?good|works?|na|todo)$/u.test(word) ||
    /^(?:已|全部|均)?(?:检查|验收|测试|验证)?(?:通过|成功|符合预期|符合要求|正常|一致|无问题|无异常|完成|正确|没问题)$/u.test(word) ||
    /^(?:同上|略|已验证|已检查|符合|无|待定)$/u.test(word) ||
    /^[.。…\s\-—✓✔✅!?？]+$/u.test(text)
  ) throw Error(label + ' 缺少具体依据')
  return text
}

// Limit the public summary without cutting a surrogate pair. Preserve the end
// as well as the beginning because it often contains the actual result.
function short(text: string, max: number) {
  if (text.length <= max) return text
  const tail = Math.floor(max / 3)
  return text.slice(0, max - tail - 1).replace(/\p{Cs}$/u, '') + '…' +
    text.slice(-tail).replace(/^\p{Cs}/u, '')
}

export function coverage(rules: string[], checks: unknown): string {
  const expectedRules = constraints(rules)
  return summarize(expectedRules, checks, expectedRules.map((_, i) => 'K' + (i + 1)))
}

export function summarize(expectedRules: string[], checks: unknown, ids: string[]): string {
  if (!Array.isArray(checks) || checks.length !== expectedRules.length)
    throw Error('验收回执须逐条覆盖共同约束')
  const results = new Map<string, string>()
  const seen = new Set<string>()
  const fields = ['id', 'expected', 'observed', 'method', 'passed']
  for (const check of checks) {
    if (!check || typeof check !== 'object' || Array.isArray(check) ||
      Object.keys(check).length !== fields.length || !fields.every((f) => Object.hasOwn(check, f)))
      throw Error('验收回执字段无效')
    const index = ids.indexOf(check.id)
    if (index < 0) throw Error('验收回执含未知约束编号')
    const id = ids[index]
    if (results.has(id)) throw Error('验收回执重复覆盖 ' + id)
    if (check.passed !== true) throw Error(id + ' 验收未通过')
    const expected = detail(check.expected, id + ' 预期', 300)
    const observed = detail(check.observed, id + ' 实测', 300)
    const method = detail(check.method, id + ' 方法', 180)
    const [want, got, how, rule] = [expected, observed, method, expectedRules[index]].map(key)
    const record = [want, got, how].join('\0')
    if (got === rule || how === rule || how === got || how === want || seen.has(record))
      throw Error(id + ' 检查依据重复，缺少独立实测')
    seen.add(record)
    const summary = expected === observed
      ? '预期与实测均为 ' + short(observed, 220)
      : '预期 ' + short(expected, 110) + '，实测 ' + short(observed, 130)
    results.set(id, id + ' ' + summary + '（' + short(method, 100) + '）')
  }
  return ids.map((id) => results.get(id)).join('\n')
}
