// Keep the review frame and its private field selection outside the guest.
// Only the current public entry and arguments go down the pipe. An
// unsolicited line, an unterminated reply or a bad exit invalidates it.
type Call = {
  name: string
  member?: string
  args: unknown[]
  tupleArgs?: number[]
  pure?: boolean
  tuple?: boolean
  raises?: boolean
  fields: string[]
  shape: boolean
}
type Json = typeof JSON & { rawJSON(text: string): object; isRawJSON(value: unknown): boolean }
const raw = JSON as Json

function parse(line: string) {
  return JSON.parse(line, (_key, v, context?: { source?: string }) => {
    if (typeof v !== 'number') return v
    // Keep each original token, including nested oversized integers and
    // noncanonical floats. pythonValue still validates the requested leaf.
    if (!context?.source) throw Error()
    return raw.rawJSON(context.source)
  })
}
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !raw.isRawJSON(v)
}
function field(value: unknown, path: string) {
  for (const key of path ? path.split('.') : []) {
    if (Array.isArray(value)) {
      if (key === 'length') {
        value = value.length
        continue
      }
      if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length) throw Error()
      value = value[Number(key)]
    } else if (object(value) && Object.hasOwn(value, key)) value = value[key]
    else throw Error()
  }
  return ['python', JSON.stringify(value)]
}

export function pythonSupervisor(id: string, calls: Call[]) {
  const rows: unknown[] = []
  let pending = '',
    kind = 'reading'
  function next() {
    const c = calls[rows.length]
    return JSON.stringify([c.name, c.member, c.args, !!c.pure, !!c.tuple, c.tupleArgs ?? []]) + '\n'
  }
  function fail(error: string) {
    kind = error
    pending = ''
    return null
  }
  return {
    first: next(),
    push(chunk: string) {
      if (kind !== 'reading') return fail('receipt')
      pending += chunk
      if (Buffer.byteLength(pending) > 524288) return fail('receipt')
      const end = pending.indexOf('\n')
      if (end < 0) return
      if (end !== pending.length - 1) return fail('receipt')
      const spec = calls[rows.length]
      try {
        const result = parse(pending)
        pending = ''
        if (!object(result) || Object.keys(result).length !== 1) return fail('receipt')
        if (Object.hasOwn(result, 'runtime') || (!spec.raises && Object.hasOwn(result, 'exception')))
          return fail('runtime')
        if (Object.hasOwn(result, 'mutation') || (spec.raises && Object.hasOwn(result, 'value')))
          return fail('mismatch')
        const key = spec.raises ? 'exception' : 'value'
        if (!Object.hasOwn(result, key) || (spec.raises && typeof result[key] !== 'string'))
          return fail('receipt')
        const value = result[key]
        const keys = spec.shape && object(value) ? Object.keys(value).sort() : null
        let values
        try {
          values = spec.fields.map((path) => field(value, path))
        } catch {
          return fail('missing')
        }
        rows.push({ keys, result: values })
        if (rows.length === calls.length) return fail('complete')
        return next()
      } catch {
        return fail('receipt')
      }
    },
    result() {
      if (kind === 'reading' || kind === 'receipt') return ''
      return JSON.stringify({ id, kind, rows })
    },
  }
}
