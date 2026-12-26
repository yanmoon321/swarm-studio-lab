// Numeric data only. These counters cannot authorize tools, certify a check,
// settle a subscription bill or substitute for the independent review.
import { visit } from 'jsonc-parser'

export type Usage = Record<string, number>
type Window = { used: number; size: number }
export type Sample = (sample: { usage?: Usage; total?: Usage; window?: Window }) => void
export const counters = [
  'input_tokens',
  'output_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'reasoning_output_tokens',
] as const

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
function valid(u: Usage) {
  return (
    count(u.input_tokens) &&
    count(u.output_tokens) &&
    Object.values(u).every(count) &&
    (u.cached_input_tokens ?? 0) + (u.cache_write_input_tokens ?? 0) <= u.input_tokens &&
    (u.reasoning_output_tokens ?? 0) <= u.output_tokens
  )
}

// Optional totals are meaningful only if *every* step supplied them.
export function plusUsage(prior: Usage | undefined, current: Usage): Usage {
  if (Object.keys(current).some((k) => !counters.some((f) => f === k)) || !valid(current))
    throw Error('无效的调用计量')
  const next: Usage = {}
  for (const k of counters) {
    if (current[k] !== undefined && (!prior || prior[k] !== undefined))
      next[k] = (prior?.[k] ?? 0) + current[k]
  }
  if (!valid(next)) throw Error('无效的调用计量')
  return next
}

// An agy 1.6.2 result is cumulative. The tested profile counts cache reads
// separately and includes thinking in output. See context-research.md.
// Preserve an explicit provenance tag at the call site. Ignore unknown shapes.
export type AgyReport = { id: string; turns: number; usage?: Usage }
export function agyReport(stdout: string): AgyReport | undefined {
  try {
    const keys: Set<string>[] = []
    const fail = () => {
      throw Error()
    }
    const enter = () => {
      if (keys.length >= 64) fail()
      keys.push(new Set())
    }
    const leave = () => {
      keys.pop()
    }
    visit(
      stdout,
      {
        onObjectBegin: enter,
        onObjectEnd: leave,
        onArrayBegin: enter,
        onArrayEnd: leave,
        onObjectProperty(key) {
          const current = keys.at(-1)
          if (!current || current.has(key)) return fail()
          current.add(key)
        },
        onError: fail,
      },
      { disallowComments: true },
    )
    const doc = JSON.parse(stdout)
    if (
      doc?.status !== 'SUCCESS' ||
      typeof doc.conversation_id !== 'string' ||
      !count(doc.num_turns) ||
      !doc.num_turns
    )
      return
    const report: AgyReport = { id: doc.conversation_id.toLowerCase(), turns: doc.num_turns }
    const u = doc.usage
    if (
      !u ||
      ![u.input_tokens, u.cache_read_tokens, u.output_tokens, u.thinking_tokens, u.total_tokens].every(
        count,
      ) ||
      u.input_tokens + u.output_tokens !== u.total_tokens
    )
      return report
    const usage = {
      input_tokens: u.input_tokens + u.cache_read_tokens,
      cached_input_tokens: u.cache_read_tokens,
      output_tokens: u.output_tokens,
      reasoning_output_tokens: u.thinking_tokens,
    }
    if (valid(usage)) report.usage = usage
    return report
  } catch {
    return
  }
}
export function agyIncrement(report: AgyReport, prior?: AgyReport) {
  if (
    !report.usage ||
    report.turns !== (prior?.turns ?? 0) + 1 ||
    (prior && (prior.id !== report.id || !prior.usage))
  )
    return
  const diff: Usage = {}
  for (const [k, n] of Object.entries(report.usage)) diff[k] = n - (prior?.usage?.[k] ?? 0)
  return valid(diff) ? diff : undefined
}

// The current window may shrink. Never add its snapshots to usage. Keep
// constant space per role and suppress step-level claims for broken series.
export function contextMeter(checkpoint?: (usage: Usage) => void) {
  let sum: Usage | undefined,
    reliable = true,
    steps = 0,
    firstInput = 0,
    firstCached: number | undefined
  let lastInput = 0,
    peakInput = 0,
    reads = 0,
    observed = false
  let window: Window | undefined,
    peakUsed = 0
  let saved: Usage | undefined
  function save(value: Usage) {
    if (!checkpoint) return
    let next: Usage
    try { next = plusUsage(undefined, value) } catch { return }
    if (next.cached_input_tokens === undefined || !(next.input_tokens || next.output_tokens)) return
    if (saved && (counters.some(k => (next[k] ?? 0) < (saved![k] ?? 0)) ||
        (next.input_tokens === saved.input_tokens && next.output_tokens === saved.output_tokens))) return
    saved = next
    checkpoint({ ...next })
  }
  const sample: Sample = ({ usage, total, window: w }) => {
    if (w && count(w.used) && count(w.size) && w.size > 0 && w.used <= w.size) {
      window = { used: w.used, size: w.size }
      peakUsed = Math.max(peakUsed, w.used)
    }
    // The fresh thread total can survive a missing last chunk. A repeated
    // notification is not a new request. Do not deduplicate equal ACP deltas.
    if (total) save(total)
    if (total && sum && counters.every(k => total[k] === sum?.[k])) return
    if (!usage) {
      reliable = false
      return
    }
    observed = true
    if (!reliable) return
    try {
      sum = plusUsage(sum, usage)
    } catch {
      reliable = false
      return
    }
    if (total && counters.some((k) => sum?.[k] !== total[k])) {
      reliable = false
      return
    }
    if (!total) save(sum)
    if (!steps) {
      firstInput = usage.input_tokens
      firstCached = usage.cached_input_tokens
    }
    lastInput = usage.input_tokens
    peakInput = Math.max(peakInput, lastInput)
    if (usage.cached_input_tokens > 0) reads++
    steps++
  }
  return {
    sample,
    summary(final?: Usage) {
      const verified = reliable && steps > 0 && !!final && counters.every((k) => sum?.[k] === final[k])
      return {
        ...(verified
          ? {
              requests: {
                steps,
                firstInput,
                firstCached,
                peakInput,
                lastInput,
                ...(sum?.cached_input_tokens !== undefined ? { requestsWithReads: reads } : {}),
              },
            }
          : observed
            ? { requestsIncomplete: true }
            : {}),
        ...(window ? { window: { ...window, peakUsed } } : {}),
      }
    },
  }
}
