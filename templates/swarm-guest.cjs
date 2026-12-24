// Only evaluated under OS kernel isolation. The host keeps all expected
// values, the pass/fail decision, the archive and capabilities to itself.
// The one-time frame id is consumed before loading any project module.
'use strict'
;(async () => {
  const fs = require('node:fs')
  const { isDeepStrictEqual: equal } = require('node:util')
  const send = fs.writeSync.bind(fs, 1)
  const { parse, stringify } = JSON
  const { hasOwn, keys, values, freeze } = Object
  const clone = structuredClone
  const root = process.cwd()
  const { join } = require('node:path')
  const { id, calls } = parse(fs.readFileSync(0, 'utf8'))
  const rows = []
  let kind
  try {
    for (const { name, member, args, pure, fields, shape } of calls) {
      kind = 'module'
      const filename = join(root, name)
      if (fs.realpathSync.native(filename) !== filename || !fs.statSync(filename).isFile()) throw Error()
      kind = 'runtime'
      const api = require(filename)
      if (member !== undefined && !hasOwn(api, member)) { kind = 'module'; throw Error() }
      const call = input => member === undefined ? api(...input) : api[member](...input)
      const copy = pure && clone(args)
      const actual = await call(args)
      if (pure) {
        kind = 'mismatch'
        if (!equal(copy, args)) throw Error()
        const first = clone(actual)
        const todo = [copy]
        while (todo.length) {
          const next = todo.pop()
          if (next && typeof next === 'object') {
            freeze(next)
            for (const value of values(next)) todo.push(value)
          }
        }
        kind = 'runtime'
        const second = await call(copy)
        kind = 'mismatch'
        if (!equal(first, second) || !equal(actual, first) || !equal(args, copy)) throw Error()
      }
      kind = 'mismatch'
      if (shape && (!actual || typeof actual !== 'object')) throw Error()
      const result = []
      for (const key of fields) {
        kind = 'missing'
        let value = actual
        for (const part of key === '' ? [] : key.split('.')) {
          if (value == null || !hasOwn(value, part)) throw Error()
          value = value[part]
        }
        kind = 'mismatch'
        // No prototype coercion, rounding, disappearing fields or BigInt tags
        // impersonated by a returned object. Encode each leaf separately.
        if (typeof value === 'bigint') result.push(['bigint', String(value)])
        else {
          const encoded = stringify(value)
          if (!encoded || !equal(value, parse(encoded))) throw Error()
          result.push(['json', encoded])
        }
      }
      rows.push({ keys: shape ? keys(actual).sort() : null, result })
    }
    kind = 'complete'
  } catch { /* Return only the first failing ordinal, never user-controlled exception text. */ }
  send(stringify({ id, kind, rows }) + '\n')
})()
