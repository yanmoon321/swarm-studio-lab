// Only evaluated under OS kernel isolation. The host keeps all expected
// values, the pass/fail decision, the archive and capabilities to itself.
// The one-time frame id is consumed before loading any project module.
'use strict'
;(async () => {
  const fs = require('node:fs')
  const { isDeepStrictEqual: equal } = require('node:util')
  const send = fs.writeSync.bind(fs, 1)
  const { parse, stringify } = JSON
  const { hasOwn, keys, values, freeze, getPrototypeOf } = Object
  const { isNativeError, isPromise, isProxy } = require('node:util').types
  const { apply } = Reflect
  const promise = Promise.prototype
  const { then } = promise
  const describe = Function.prototype.toString
  const errors = new Map([Error, TypeError, RangeError, ReferenceError, SyntaxError, EvalError, URIError, AggregateError]
    .map(type => [type.prototype, type.name]))
  function exception(reason) {
    const type = isNativeError(reason) && errors.get(getPrototypeOf(reason))
    if (!type) throw Error()
    return type
  }
  // Resolve the export before entering the exceptional call. Never inspect
  // project-supplied names, messages or thenables as proof of an error.
  function observe(api, member, input) {
    const fn = member === undefined ? api : api[member]
    if (typeof fn !== 'function' || isProxy(fn) || /^class\b/.test(apply(describe, fn, []))) throw Error()
    let value
    try { value = apply(fn, member === undefined ? undefined : api, input) }
    catch (reason) { return ['throw', exception(reason)] }
    if (!isPromise(value) || getPrototypeOf(value) !== promise || hasOwn(value, 'constructor')) throw Error()
    return apply(then, value, [() => { throw Error() }, reason => ['reject', exception(reason)]])
  }
  const clone = structuredClone
  const root = process.cwd()
  const { join } = require('node:path')
  const { id, calls } = parse(fs.readFileSync(0, 'utf8'))
  const rows = []
  let kind
  try {
    for (const { name, member, args, pure, fields, shape, raises } of calls) {
      kind = 'module'
      const filename = join(root, name)
      if (fs.realpathSync.native(filename) !== filename || !fs.statSync(filename).isFile()) throw Error()
      kind = 'runtime'
      const api = require(filename)
      if (member !== undefined && !hasOwn(api, member)) { kind = 'module'; throw Error() }
      const call = raises ? input => observe(api, member, input)
        : input => member === undefined ? api(...input) : api[member](...input)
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
      if (raises) {
        rows.push({ keys:null, result:[actual] })
        continue
      }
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
