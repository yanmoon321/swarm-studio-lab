// Local delivery accounting for Swarm --metrics. No provider API or history scan.
import { pathToFileURL } from 'node:url'

function count(n) {
  return Number.isSafeInteger(n) && n >= 0
}

function object(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x)
}

function ratio(n, d) {
  return d > 0 ? n / d : null
}

function sum(rows, key) {
  return rows.reduce((total, r) => total + r[key], 0)
}

// Accept extracted metrics or a single work event. Never print event text.
function decode(call) {
  if (!object(call)) return null
  if (!Object.hasOwn(call, 'type')) return call
  const marker = '调用统计 '
  if (call.type !== 'work' || call.kind !== 'run' || typeof call.detail !== 'string' ||
      !call.detail.startsWith(marker)) return null
  try {
    const data = JSON.parse(call.detail.slice(marker.length))
    return object(data) ? data : null
  } catch {
    return null
  }
}

function tokens(call) {
  if (!object(call) || !object(call.usage)) return null
  // A raw resumed Codex CLI result may include prior turns.
  if (call.usageScope === 'agy-turn-delta') {
    if (call.usageBasis !== 'agy-excludes-cache-reads') return null
  } else if (call.resumed || Object.hasOwn(call, 'usageScope')) return null
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    cache_write_input_tokens: written = 0, reasoning_output_tokens: thinking = 0 } = call.usage
  if (![input, cached, output, written, thinking].every(count) ||
      cached + written > input || thinking > output) return null
  return { input, cached, written, fresh: input - cached - written, output }
}

function context(call) {
  const r = call?.requests
  if (!object(r) || call.requestsIncomplete || !count(r.steps) || r.steps === 0) return null
  const { steps, firstInput: first, lastInput: last, peakInput: peak } = r
  if (![first, last, peak].every(count) || first > peak || last > peak ||
      (steps === 1 && (first !== last || last !== peak))) return null
  return { steps, first, last, peak, growth: last - first }
}

function windowInfo(call) {
  const w = call?.window
  if (!object(w) || ![w.size, w.used, w.peakUsed].every(count) ||
      !w.size || w.used > w.size || w.used > w.peakUsed) return null
  // peakUsed can belong to another capacity.
  return { remaining: w.size - w.used, fraction: w.used / w.size, peakUsed: w.peakUsed }
}

function total(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.some(r => !r)) return null
  const result = {}
  for (const k of ['input', 'cached', 'written', 'fresh', 'output']) {
    const n = sum(rows, k)
    if (!count(n)) return null
    result[k] = n
  }
  return result
}

function estimate(t, rates) {
  if (!t || !Array.isArray(rates) || rates.length !== 4 ||
      !rates.every(x => Number.isFinite(x) && x >= 0)) return null
  const cost = (t.fresh * rates[0] + t.cached * rates[1] +
    t.written * rates[2] + t.output * rates[3]) / 1e6
  return Number.isFinite(cost) ? cost : null
}

function route(run) {
  if (!object(run)) return null
  const fields = [run.provider, run.model, run.effort]
  return fields.every(x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(x))
    ? fields.join('/') : null
}

function attempt(run) {
  const key = route(run)
  if (!key || !Array.isArray(run.calls) || !count(run.wallMs) ||
      typeof run.delivered !== 'boolean' || typeof run.firstPass !== 'boolean' ||
      (run.firstPass && !run.delivered)) throw Error('Invalid attempt')
  const calls = run.calls.map(decode)
  const valid = calls.map(tokens)
  const contexts = calls.map(context).filter(Boolean)
  const windows = calls.map(windowInfo).filter(Boolean)
  return { key, delivered: run.delivered, firstPass: run.firstPass, wallMs: run.wallMs,
    calls: calls.length, measured: valid.filter(Boolean).length, usage: total(valid),
    contexts, windows }
}

function tails(rows) {
  if (!rows.length) return null
  const times = rows.map(r => r.wallMs).sort((a, b) => a - b)
  return { p50: times[Math.ceil(times.length * 0.5) - 1],
    p95: times[Math.ceil(times.length * 0.95) - 1], max: times.at(-1) }
}

function pressure(rows) {
  const contexts = rows.flatMap(r => r.contexts)
  const windows = rows.flatMap(r => r.windows)
  return {
    profiles: contexts.length,
    maxInput: contexts.reduce((n, c) => n === null || c.peak > n ? c.peak : n, null),
    maxGrowth: contexts.reduce((n, c) => n === null || c.growth > n ? c.growth : n, null),
    samples: windows.length,
    tight: windows.filter(w => w.fraction >= 0.875).length,
    minRemaining: windows.reduce((n, w) => n === null || w.remaining < n ? w.remaining : n, null),
  }
}

function group(rows, rates) {
  const delivered = rows.filter(r => r.delivered).length
  const firstPass = rows.filter(r => r.firstPass).length
  const usage = total(rows.map(r => r.usage))
  const cost = estimate(usage, rates)
  const wallMs = sum(rows, 'wallMs')
  if (![wallMs, sum(rows, 'calls'), sum(rows, 'measured')].every(count)) throw Error('Overflow')
  return { key: rows[0].key, attempts: rows.length, delivered, firstPass,
    firstPassRate: ratio(firstPass, rows.length), calls: sum(rows, 'calls'), measured: sum(rows, 'measured'),
    usage, cacheShare: usage ? ratio(usage.cached, usage.input) : null,
    cost, costPerDelivery: cost === null ? null : ratio(cost, delivered),
    wallMs, msPerDelivery: ratio(wallMs, delivered), latency: tails(rows), context: pressure(rows) }
}

function report(runs, prices) {
  if (!Array.isArray(runs)) throw Error('Expected attempts')
  const groups = new Map()
  for (const run of runs) {
    const row = attempt(run)
    if (!groups.has(row.key)) groups.set(row.key, [])
    groups.get(row.key).push(row)
  }
  return [...groups.keys()].sort().map(key => group(groups.get(key), prices?.[key]))
}

export { decode, tokens, context, windowInfo, total, estimate, route, attempt, tails, pressure, group, report }

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = []
    let bytes = 0
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > 16 * 1024 * 1024) throw Error()
      chunks.push(chunk)
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    process.stdout.write(JSON.stringify(report(data.runs, data.prices), null, 2) + '\n')
  } catch {
    process.stderr.write('Expected UTF-8 JSON with runs and optional prices (maximum 16 MiB).\n')
    process.exitCode = 1
  }
}
