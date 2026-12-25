import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

// Short-lived host-managed exchanges. Never rewrite Codex or another
// executor's private transcript, the Rust journal, or the review evidence.
const action = z.strictObject({ tool: z.string().min(1).max(64), input: z.record(z.string(), z.unknown()) })
export type Action = z.infer<typeof action>
export type Exchange = { action: Action; observation: string }
export type Frame = {
  instructions:string
  tools:{name:string;description:string;inputSchema:object}[]
  schema:object
  prompt:string
  history:Exchange[]
}

function eligible(call: Action, result: string, protectedPaths: ReadonlySet<string>) {
  try {
    if (Buffer.byteLength(result) < 1024) return false
    if (call.tool === 'read_source') {
      const files = call.input.files
      if (
        !Array.isArray(files) ||
        !files.length ||
        files.some((p) => typeof p !== 'string' || protectedPaths.has(p))
      )
        return false
      const list: unknown = JSON.parse(result)
      return (
        Array.isArray(list) &&
        list.length === files.length &&
        list.every(
          (row, i) =>
            Array.isArray(row) && row.length === 2 && row[0] === files[i] && typeof row[1] === 'string',
        )
      )
    }
    if (call.tool !== 'run_selftest') return false
    const row = JSON.parse(result)
    return (
      row?.code === 0 &&
      row.trimmed === false &&
      row.stderr === '' &&
      typeof row.stdout === 'string' &&
      Object.keys(row).every((k) => ['code', 'stdout', 'stderr', 'trimmed'].includes(k))
    )
  } catch {
    return false
  }
}

// Bound the extra, already maskable history retained to avoid rewriting a
// working prefix. This is a wire-byte cap, never a tokenizer or price model.
const maxDeferredBytes = 64 * 1024
type Hint = { usage?: Record<string, number>; window?: { used: number; size: number }; readWeight?: number }

// Always keep a full copy of the newest result. Never trim public contracts,
// human/board messages, open diagnostics, candidate review or replay.
// A recall returns the exact original observation, not a new check.
export function observations(options: { author: boolean; protect?: readonly string[]; repair?: boolean; dedupe?: boolean }) {
  const keep = new Set(options.protect)
  const history: (Exchange & { short?: string; wire: number; net: number; group?: number })[] = []
  const hidden = new Set<number>()
  const masks = options.author && !options.repair
  const dedupe = masks && options.dedupe
  let references = 0,
    referenceBytes = 0
  let bytes = 0,
    saved = 0,
    restored = 0
  let opening: number | undefined, previousWindow: Hint['window']
  let pressure = false, pressureFrames = 0, remasked = 0
  let warm = false,
    batches = 0,
    peakDeferredBytes = 0
  let readWeight = 1,
    deferredCost = 0,
    projected = 0,
    interrupted = false,
    sawHistory = false
  function update({ usage, window, readWeight: weight }: Hint) {
    // Only a bridge with a consistent, explicit steep read discount can opt in.
    // Unpriced sessions and prices outside the studied range stay on rolling.
    if (!history.length && typeof weight === 'number' && weight >= 0 && weight <= 0.1) readWeight = weight
    if (weight !== readWeight) readWeight = 1
    const input = usage?.input_tokens,
      cached = usage?.cached_input_tokens
    if (!history.length && input !== undefined && Number.isSafeInteger(input) && input > 0) opening = input
    // Shared tools or a system prompt alone may be warm. Wait for the
    // read count to exceed the whole first input before deferring edits.
    if (sawHistory && (cached === undefined || cached === 0)) interrupted = true
    warm =
      !interrupted &&
      readWeight < 1 &&
      opening !== undefined &&
      input !== undefined &&
      cached !== undefined &&
      Number.isSafeInteger(input) &&
      Number.isSafeInteger(cached) &&
      cached > opening &&
      cached <= input
    if (warm) sawHistory = true
    if (
      window &&
      Number.isSafeInteger(window.used) &&
      Number.isSafeInteger(window.size) &&
      window.used >= 0 &&
      window.size > 0 &&
      window.used <= window.size
    ) {
      // Compare adjacent samples from the same capacity. Enter early only
      // when another observed increase would exhaust the last quarter.
      // Hysteresis prevents bouncing across the one-eighth boundary.
      const { used, size } = window
      const remaining = size - used
      const previous = previousWindow?.size === size ? previousWindow : undefined
      const growth = previous ? used - previous.used : 0
      pressure = masks && (remaining <= size / 8 ||
        (remaining < size / 4 && !!previous && (pressure || growth >= remaining)))
      if (pressure || growth >= remaining) warm = false
      previousWindow = { used, size }
    } else {
      previousWindow = undefined
      pressure = false
      if (window) warm = false
    }
  }
  return {
    get recall() {
      return masks
    },
    append(request: Action, result: string, hint: Hint = {}, originalBytes = 0) {
      const parsed = action.parse(request)
      const id = history.length + 1
      // Compact source projection must not buy extra host tool budget.
      const size = Math.max(Buffer.byteLength(result),originalBytes)
      const cost = size + Buffer.byteLength(JSON.stringify(request))
      if (history.length >= 128 || !Number.isSafeInteger(size) || size > 384 * 1024 || cost + bytes > 8 * 1024 * 1024)
        throw Error('受限执行超出本轮交互预算')
      bytes += cost
      // A successful recall is another copy of an approved result. Reuse
      // the original handle only on exact equality, never build a handle chain.
      const index = parsed.input.index
      const original = parsed.tool === 'read_observation' && typeof index === 'number' && hidden.has(index)
        ? history[index - 1] : undefined
      let short = original?.observation === result ? original.short : undefined
      let group: number | undefined
      if (masks && eligible(parsed, result, keep)) {
        // Only canonical, self-contained successful tools. A reuse call
        // could name a different saved script. A recall must return text.
        if (
          dedupe &&
          Object.keys(parsed.input).length === 1 &&
          (parsed.tool === 'read_source' || typeof parsed.input.script === 'string') &&
          JSON.stringify(JSON.parse(result)) === result
        ) {
          const equal = history.find(
            (row) => row.group !== undefined && row.observation === result && isDeepStrictEqual(row.action, parsed),
          )
          group = equal?.group ?? id
        }
        short = JSON.stringify({
          observation: id,
          bytes: size,
          tool: parsed.tool,
          status: 'ok',
          recall: 'read_observation',
          sha256: createHash('sha256').update(result).digest('hex'),
        })
      }
      update(hint)
      const entry = { action: structuredClone(parsed), observation: result }
      const wire = masks && readWeight < 1 ? Buffer.byteLength(JSON.stringify(entry)) : 0
      const net =
        short === undefined
          ? 0
          : wire
            ? wire - Buffer.byteLength(JSON.stringify({ ...entry, observation: short }))
            : size
      history.push({ ...entry, short, wire, net, group })
    },
    view(): Exchange[] {
      // Compare the accumulated price of carrying old results with one
      // prefix rebuild. Only the previous frame can have been cached.
      const fresh = projected !== history.length
      if (fresh) {
        projected = history.length
        if (pressure) pressureFrames++
        const boundary = history.length - (pressure ? 1 : 2)
        let pending = 0,
          suffix = 0
        for (let i = 0; i < history.length - 1; i++) {
          const row = history[i]
          if (i < boundary && !hidden.has(i + 1)) pending += row.net
          if (pending) suffix += row.wire
        }
        if (pending) {
          deferredCost += readWeight * pending
          const rebuildCost = (1 - readWeight) * Math.max(0, suffix - pending)
          if (!warm || deferredCost >= rebuildCost || pending >= maxDeferredBytes) {
            batches++
            deferredCost = 0
            for (let i = 0; i < boundary; i++) {
              if (history[i].short === undefined || hidden.has(i + 1)) continue
              if (history[i].action.tool === 'read_observation') remasked++
              hidden.add(i + 1)
            }
          } else peakDeferredBytes = Math.max(peakDeferredBytes, pending)
        }
      }
      // Project only after normal masking. Never change an older row
      // because a duplicate arrived. Keep one direct target per visibility
      // class, so a live result can never point at a hidden handle.
      const visible = dedupe ? new Map<number, number>() : undefined
      return history.map(({ action, observation, short, group }, i) => {
        const folded = short !== undefined && hidden.has(i + 1)
        if (folded) {
          if (fresh) saved += Buffer.byteLength(observation) - Buffer.byteLength(short)
          observation = short
        }
        if (group !== undefined && visible) {
          const key = folded ? -group : group
          const prior = visible.get(key)
          if (prior === undefined) visible.set(key, i)
          else {
            const ref = JSON.stringify({ sameAs: 'history[' + prior + '].observation', status: 'ok' })
            if (fresh) {
              references++
              referenceBytes += Buffer.byteLength(JSON.stringify(observation)) - Buffer.byteLength(JSON.stringify(ref))
            }
            observation = ref
          }
        }
        return { action: structuredClone(action), observation }
      })
    },
    read(index: number) {
      if (!Number.isSafeInteger(index) || !hidden.has(index)) throw Error('本轮没有对应的折叠观测')
      restored++
      return history[index - 1].observation
    },
    counts() {
      return {
        observations: history.length,
        masked: hidden.size,
        restored,
        elidedResponseBytes: saved,
        batches,
        peakDeferredBytes,
        pressureFrames,
        remasked,
        ...(dedupe ? { references, referenceBytes } : {}),
      }
    },
    clear() {
      history.length = 0
      hidden.clear()
      bytes = saved = restored = batches = peakDeferredBytes = 0
      warm = interrupted = sawHistory = pressure = false
      remasked = pressureFrames = 0
      references = referenceBytes = 0
      opening = undefined
      previousWindow = undefined
      deferredCost = projected = 0
      readWeight = 1
    },
  }
}
