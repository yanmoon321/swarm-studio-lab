// Keep the review frame and its private field selection outside the guest.
// Only the current public entry and arguments go down the pipe. An
// unsolicited line, an unterminated reply or a bad exit invalidates it.
type Call = {
  name: string
  member?: string
  args: unknown[]
  tupleArgs?: number[]
  floatArgs?: string[]
  pure?: boolean
  tuple?: boolean
  raises?: boolean
  fields: string[]
  shape: boolean
}
type Json = typeof JSON & { rawJSON(text: string): object; isRawJSON(value: unknown): boolean }
const raw = JSON as Json

// RFC 6901 paths are relative to args. Only an existing safe integer can
// become a float. Keep the archive ordinary JSON and encode at the last hop.
export function pythonArguments(args:unknown[], paths?:string[]) {
  if (paths===undefined) return args
  if (!Array.isArray(paths) || !paths.length) throw Error()
  const copy=structuredClone(args)
  for (const [i,path] of paths.entries()) {
    if (typeof path!=='string' || !path.startsWith('/') || /~(?![01])/.test(path) ||
        (i && paths[i-1]>=path)) throw Error()
    const parts=path.slice(1).split('/')
    let value:unknown=copy
    for (const [j,part] of parts.entries()) {
      const key=part.replaceAll('~1','/').replaceAll('~0','~')
      if (!object(value) && !Array.isArray(value)) throw Error()
      if (!Object.hasOwn(value,key) || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key))) throw Error()
      const parent=value as Record<string,unknown>
      value=parent[key]
      if (j===parts.length-1) {
        if (!Number.isSafeInteger(value)) throw Error()
        parent[key]=raw.rawJSON(String(value)+'.0')
      }
    }
  }
  return copy
}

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
    return JSON.stringify([c.name, c.member, pythonArguments(c.args,c.floatArgs), !!c.pure, !!c.tuple, c.tupleArgs ?? []]) + '\n'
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
