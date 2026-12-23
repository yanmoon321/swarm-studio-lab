import fs from 'node:fs'
import path from 'node:path'
import { hash, json, locked, parse, save, type Repo } from './workspace.js'

const ticket = (r: Repo, session: string) =>
  path.join(r.state, 'confirm', hash(r.root + '\0' + session) + '.json')

export function approve(r: Repo, session: string, prompt: string) {
  const filename = ticket(r, session)
  if (!fs.existsSync(filename)) return false
  return locked(r.state, () => {
    if (!fs.existsSync(filename)) return false
    const code = prompt.trim().match(/^@workflow approve ([0-9a-f]{12})$/)?.[1]
    if (code) {
      const pending = parse(filename)
      if (pending.hash.slice(0, 12) === code && pending.expires > Date.now()) {
        save(filename, json({ ...pending, approved: true }))
        return true
      }
    }
    fs.rmSync(filename, { force: true })
    return false
  })
}

// Only the exact tool and argument digest can consume a ticket, once in this session.
export function confirmation(r: Repo, session: string, tool: string, args: unknown) {
  const filename = ticket(r, session)
  const key = hash(json([tool, args]))
  return locked(r.state, () => {
    const old = fs.existsSync(filename) ? parse(filename) : null
    if (old?.approved && old.hash === key && old.expires > Date.now()) {
      fs.unlinkSync(filename)
      return
    }
    save(filename, json({ hash: key, expires: Date.now() + 300000, approved: false }))
    return (
      '请先向用户展示具体操作与影响。确认请用户单独发送 @workflow approve ' +
      key.slice(0, 12) +
      ' （五分钟内，仅本次参数有效）'
    )
  })
}
