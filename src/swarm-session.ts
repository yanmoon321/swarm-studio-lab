import fs from 'node:fs'
import type { Job } from './jobs.js'
import type { Route } from './swarm-platform.js'
import { hash } from './workspace.js'

type Slot = { key: string; thread?: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

// One instance per Swarm execution. Opting in lets Codex persist its own
// sessions. Keep only a binding digest and a confirmed ID in the executor.
export function writerSessions(run: string, enabled: boolean) {
  const slots = new Map<string, Slot>()
  const owners = new Map<string, string>()

  // Call after the task and policy checks in development.prompt, with the
  // freshly generated launch arguments, before appending the stdin marker.
  function open(name: string, job: Job | undefined, root: string, route: Route, exe: string, argv: string[]) {
    const previous = slots.get(name)
    slots.delete(name)
    if (!enabled || !job || name === 'coordinator' || name === 'verifier' ||
        job.readOnly || job.role !== 'build' || job.status !== 'running' ||
        job.allocation?.batch !== run || !job.policyDigest || !job.baseline || !job.owns?.length ||
        job.provider !== 'codex' || route.provider !== 'codex' || !route.model || !route.effort ||
        job.model !== route.model || job.effort !== route.effort) return

    const flag = argv.indexOf('--ephemeral')
    const cwd = argv.indexOf('-C')
    if (flag < 1 || argv[flag - 1] !== 'exec' || cwd < 0 || argv[cwd + 1] !== root) return
    const dir = fs.lstatSync(root, { bigint: true })
    if (!dir.isDirectory()) throw Error('独立开发工作区已移动')
    // Preserve new output paths and per-turn MCP capabilities on the command.
    // Only their values are excluded from the launch identity.
    const stable = argv.map((arg, i) =>
      argv[i - 1] === '-o' || argv[i - 1] === '--output-schema' ||
      arg.startsWith('mcp_servers.aw_swarm.url=') ? null : arg)
    const key = hash(JSON.stringify([
      run, name, job.id, job.root, job.task, job.owns, job.baseline, job.references, job.policyDigest,
      root, [dir.dev, dir.ino, dir.birthtimeNs].join(':'), route.model, route.effort, exe, stable,
    ]))
    const resume = previous?.key === key ? previous.thread : undefined
    const slot: Slot = { key }
    slots.set(name, slot)
    argv.splice(flag, 1)
    if (resume) argv.push('resume', resume)

    let observed: string | null | undefined
    return {
      resumed: !!resume,
      observe(event: unknown) {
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
        if (resume && observed !== resume) throw Error('Codex 未确认原开发会话，停止本轮交付')
        if (!observed || slots.get(name) !== slot) return
        if (owners.has(observed) && owners.get(observed) !== key)
          throw Error('Codex 开发会话与原分工不一致')
        owners.set(observed, key)
        slot.thread = observed
      },
    }
  }
  return { open }
}
