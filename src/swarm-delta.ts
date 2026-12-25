import { createHash } from 'node:crypto'
import type { Frame } from './swarm-exchange.js'

// A transport extension between the host and a trusted ACP bridge only.
// Each side owns one instance per process for one role invocation. Sessions
// and their tool authorizations are still opened and closed independently.
export const frameDelta = 'swarm-studio/frame-delta-v1'
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
type Row = Frame['history'][number]
type Delta = { replace: [number, string][]; append: Row }
type Tag = { base: string; target: string }
const invalid = () => Error('ACP 增量帧无法还原')
const block = (text: string) => [{ type: 'text' as const, text }]

// The exchange always places history last. Reuse JSON escaping for large
// unchanged observations, even for peers that still require full frames.
// This cache is private to one invocation and stores only the visible view.
export function frameText() {
  let cache: { action: string; observation: string; json: string; size: number }[] = []
  return (frame: Frame) => {
    const rows = frame.history
    if (!rows.some(r => r.observation.length >= 1024)) {
      cache = []
      return JSON.stringify(frame)
    }
    const head = JSON.stringify({ ...frame, history: [] })
    if (!head.endsWith(',"history":[]}')) return JSON.stringify(frame)
    let remaining = 1024 * 1024
    const next: typeof cache = []
    const parts = rows.map((row, i) => {
      if (row.observation.length < 1024 || row.observation.length > remaining) return JSON.stringify(row)
      const keys = Object.keys(row)
      if (keys.length !== 2 || keys[0] !== 'action' || keys[1] !== 'observation') return JSON.stringify(row)
      const action = JSON.stringify(row.action)
      const old = cache[i]
      let entry = old
      if (!old || old.observation !== row.observation || old.action !== action) {
        const json = JSON.stringify(row)
        entry = { action, observation: row.observation, json, size: Buffer.byteLength(json) }
      }
      if (entry.size <= remaining) {
        remaining -= entry.size
        next[i] = entry
      }
      return entry.json
    })
    cache = next
    return head.slice(0,-2) + parts.join(',') + ']}'
  }
}

export function frameSender() {
  const encode = frameText()
  let previous: { hash: string; observations: string[] } | undefined
  return (frame: Frame, base: unknown) => {
    const text = encode(frame)
    const target = digest(text)
    const prior = previous
    const rows = frame.history
    previous = { hash: target, observations: rows.map(r => r.observation) }
    // The exchange appends one immutable action at a time. Masking can
    // replace several older observations, even far from the latest action.
    if (prior && base === prior.hash && rows.length === prior.observations.length + 1) {
      const replace: Delta['replace'] = []
      prior.observations.forEach((value, i) => {
        if (rows[i].observation !== value) replace.push([i, rows[i].observation])
      })
      const delta: Delta = { replace, append: rows[rows.length - 1] }
      const patch = JSON.stringify(delta)
      const saved = Buffer.byteLength(text) - Buffer.byteLength(patch)
      // Leave room for the tag, base advertisement and acknowledgement.
      if (saved > 512) return {
        body: { prompt: block(patch), _meta: { [frameDelta]: { base, target } } },
        saved, target,
      }
    }
    return { body: { prompt: block(text) }, saved: 0, target: undefined }
  }
}

// Optional bridge-side adapter. Keep only the last visible projection.
// Never forward an encoded patch, its tag or a partial frame to a model.
export function frameReceiver() {
  let last: { hash: string; frame: Frame } | undefined
  return {
    get base() { return last?.hash },
    clear() { last = undefined },
    accept(text: string, meta?: Record<string, unknown> | null) {
      const prior = last
      last = undefined
      try {
        const tag = meta?.[frameDelta] as Tag | undefined
        let frame: Frame
        if (tag === undefined) {
          frame = JSON.parse(text)
        } else {
          if (!prior || tag?.base !== prior.hash || typeof tag.target !== 'string') throw invalid()
          const delta: Delta = JSON.parse(text)
          const rows = prior.frame.history
          if (!Array.isArray(delta.replace) || delta.replace.length > rows.length || rows.length >= 128)
            throw invalid()
          let index = -1
          for (const pair of delta.replace) {
            if (!Array.isArray(pair) || pair.length !== 2) throw invalid()
            const [i, value] = pair
            if (!Number.isInteger(i) || i <= index || i >= rows.length || typeof value !== 'string')
              throw invalid()
            rows[i].observation = value
            index = i
          }
          rows.push(delta.append)
          frame = prior.frame
          text = JSON.stringify(frame)
        }
        if (typeof frame.prompt !== 'string' || !Array.isArray(frame.tools) ||
            !Array.isArray(frame.history) || frame.history.length > 128 ||
            frame.history.some(r => typeof r?.action?.tool !== 'string' || typeof r.observation !== 'string'))
          throw invalid()
        const hash = digest(text)
        if (tag !== undefined && tag.target !== hash) throw invalid()
        last = { hash, frame }
        return { text, receipt: tag === undefined ? undefined : { [frameDelta]: hash } }
      } catch {
        throw invalid()
      }
    },
  }
}
