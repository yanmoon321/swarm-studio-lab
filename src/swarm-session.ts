import fs from 'node:fs'
import type { AgyReport } from './swarm-usage.js'
import type { Job } from './jobs.js'
import type { Route } from './swarm-platform.js'
import { hash } from './workspace.js'

type Slot = { key: string; thread?: string; agy?: AgyReport }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// Run-local only. Each native CLI has its own explicit opt-in. Keep the
// confirmed id, numeric baseline and binding digest out of the board.
export function writerSessions(run: string, enabled: boolean, enableAgy = false) {
  const slots = new Map<string, Slot>()
  const owners = new Map<string, string>()

  // Call after the task and policy checks in development.startTask, with the
  // freshly generated launch arguments, before appending the stdin marker.
  function open(name: string, job: Job | undefined, root: string, route: Route, exe: string, argv: string[]) {
    const previous = slots.get(name)
    slots.delete(name)
    const agy = route.provider === 'agy'
    if (!(agy ? enableAgy : enabled && route.provider === 'codex') || !job || name === 'coordinator' || name === 'verifier' ||
        job.readOnly || job.role !== 'build' || job.status !== 'running' ||
        job.allocation?.batch !== run || !job.policyDigest || !job.baseline || !job.owns?.length ||
        job.provider !== route.provider || !route.model || !route.effort ||
        job.model !== route.model || job.effort !== route.effort) return

    const flag = argv.indexOf('--ephemeral')
    const cwd = argv.indexOf('-C')
    if (agy) {
      const selected = (key:string,value:string) => argv.includes(key) && argv[argv.indexOf(key)+1] === value
      if (!selected('--output-format','json') || !selected('--model',route.model) || !selected('--effort',route.effort) ||
          !argv.includes('--json-schema') || !argv.includes('--sandbox') || argv.at(-1)!=='-p' ||
          argv.some(arg => /^(?:--(?:continue|conversation|dangerously-skip-permissions)|-c)(=|$)/.test(arg))) return
      argv.splice(-1,0,'--no-server','--disable-slash-commands')
    } else if (flag < 1 || argv[flag - 1] !== 'exec' || cwd < 0 || argv[cwd + 1] !== root) return
    const dir = fs.lstatSync(root, { bigint: true })
    if (!dir.isDirectory()) throw Error('独立开发工作区已移动')
    // Preserve new output paths and per-turn MCP capabilities on the command.
    // Only their values are excluded from the launch identity.
    const stable = agy ? argv : argv.map((arg, i) =>
      argv[i - 1] === '-o' || argv[i - 1] === '--output-schema' ||
      arg.startsWith('mcp_servers.aw_swarm.url=') ? null : arg)
    const key = hash(JSON.stringify([
      run, name, job.id, job.root, job.task, job.owns, job.baseline, job.references, job.policyDigest,
      root, [dir.dev, dir.ino, dir.birthtimeNs].join(':'), route.provider, route.model, route.effort, exe, stable,
    ]))
    const resume = previous?.key === key ? previous.thread : undefined
    const slot: Slot = { key }
    slots.set(name, slot)
    if (agy) {
      if (resume) argv.splice(-1, 0, '--conversation', resume)
    } else {
      argv.splice(flag, 1)
      if (resume) argv.push('resume', resume)
    }

    let observed: string | null | undefined
    return {
      resumed: !!resume,
      agyPrevious: agy && resume ? previous?.agy : undefined,
      observeAgy(report: AgyReport | undefined) {
        if (!agy) return
        if (observed !== undefined) throw Error('Antigravity 重复的会话回执')
        const expected = resume ? (previous?.agy?.turns ?? -1) + 1 : 1
        observed = report && uuid.test(report.id) && report.turns === expected ? report.id.toLowerCase() : null
        if (resume && observed !== resume) throw Error('Antigravity 未确认原开发会话，停止本轮交付')
        if (!resume && report && (owners.has(report.id.toLowerCase()) || report.turns!==1))
          throw Error('Antigravity 不能接收已有会话的首次回执')
        if (observed && report) slot.agy = { id:observed, turns:report.turns, usage:report.usage }
      },
      observe(event: unknown) {
        if (agy) return
        if (!event || typeof event !== 'object' || !('type' in event) || event.type !== 'thread.started') return
        const id = 'thread_id' in event ? event.thread_id : null
        observed = observed === undefined && typeof id === 'string' && uuid.test(id) ? id.toLowerCase() : null
        if (resume && observed !== resume) return Error('Codex 未确认原开发会话，停止本轮交付')
        if (observed && owners.has(observed) && owners.get(observed) !== key)
          return Error('Codex 开发会话与原分工不一致')
        return undefined
      },
      // Never retry a possibly executed write. An unconfirmed first turn
      // gets a full prompt next time, a mismatched resume cannot be accepted.
      commit() {
        if (resume && observed !== resume) throw Error('未确认原开发会话，停止本轮交付')
        if (!observed || slots.get(name) !== slot) return
        if (owners.has(observed) && owners.get(observed) !== key)
          throw Error('开发会话与原分工不一致')
        owners.set(observed, key)
        slot.thread = observed
      },
    }
  }
  return { open }
}
