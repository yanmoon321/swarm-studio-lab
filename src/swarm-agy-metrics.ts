import { agyIncrement, type AgyReport, type Usage } from './swarm-usage.js'

// The session gate retains the exact cumulative usage object only for a
// confirmed handoff. Key on that object, never on a name or a transcript id.
// Native turns can cover multiple requests. These are signed differences
// between turn totals, not an estimate of evicted or recoverable tokens.
export function agyTurnMetrics() {
  const history = new WeakMap<Usage, { input: number; output: number; olderEnd?: number }>()
  return (report: AgyReport, prior?: AgyReport) => {
    const usage = agyIncrement(report, prior)
    if (!usage || !report.usage) return
    const last = prior?.usage && history.get(prior.usage)
    const input = usage.input_tokens
    const read = usage.cached_input_tokens
    const olderEnd = last && last.input + last.output
    history.set(report.usage, {
      input, output: usage.output_tokens,
      ...(Number.isSafeInteger(olderEnd) ? { olderEnd } : {}),
    })
    if (!last) return { usage }
    return {
      usage,
      agyContinuation: {
        turn: report.turns,
        inputGrowth: input - last.input,
        readGap: last.input - read,
        ...(last.olderEnd === undefined ? {} : { readMinusEarlierEnd: read - last.olderEnd }),
      },
    }
  }
}
