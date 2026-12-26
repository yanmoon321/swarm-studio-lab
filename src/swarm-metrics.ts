import { contextMeter, counters as fields, type Usage } from './swarm-usage.js'

// Measure locally observable intervals. A CLI turn can contain many model
// requests. Tool intervals can overlap or nest (tool_call / command_execution).
const tools = new Set(['tool_call', 'command_execution', 'file_change', 'mcp_tool_call', 'web_search', 'collab_tool_call'])

type Item = {
  type?: string; id?: string; server?: string; tool?: string; status?: string; exit_code?: number
  result?: { isError?: boolean; is_error?: boolean }
}

// Only retain an allowlisted category. No command, arguments, result or arbitrary
// tool/server labels should make it into telemetry.
function mail(item: Item) {
  if (item.type !== 'mcp_tool_call') return 'other'
  if (typeof item.server !== 'string' || typeof item.tool !== 'string') return undefined
  if (item.server === 'aw_swarm') {
    if (item.tool === 'swarm_read') return 'read'
    if (item.tool === 'swarm_post') return 'post'
  }
  return 'other'
}

function union() {
  let depth = 0, since = 0, ms = 0, paired = false, invalid = false
  return {
    begin(at: number) { if (depth++ === 0) since = at },
    end(at: number) {
      if (--depth === 0) ms += at - since
      paired = true
    },
    discard() { invalid = true },
    elapsed() { return paired && !invalid && !depth ? ms : undefined },
  }
}

export function callMetrics(clock = () => Math.round(performance.now()), checkpoint?: (usage: Usage) => void) {
  const received = clock()
  let start = received, spawned: number | undefined, thread: number | undefined
  let first: number | undefined, action: number | undefined, completed: number | undefined
  let calls = 0, unmatched = 0, firstCommandMs: number | undefined
  const active = new Map<string, { type: string; mail: ReturnType<typeof mail> }>()
  const all = union(), command = union(), mcp = union(), both = union()
  const stats = {
    batches: 0, mailOnlyBatches: 0, readOnlyBatches: 0, mixedBatches: 0, otherBatches: 0, unclassifiedBatches: 0,
    commands: 0, commandFailures: 0, fileChanges: 0, fileChangeFailures: 0,
    mcpCalls: 0, mcpFailures: 0, posts: 0, postFailures: 0, reads: 0, readFailures: 0,
  }
  // JSONL has no parent IDs. Classify only isolated tool_call intervals
  // containing complete child pairs. Overlapping wrappers have no unique owner.
  let batch: { read: boolean; post: boolean; other: boolean } | undefined
  // For a closed, unambiguous wrapper, measure the gap to its first command
  // since the later of wrapper start and the last completed child. If another
  // child is still running, attribution is ambiguous. The gap can include
  // local code and tool dispatch. It does not measure sandbox startup alone.
  let lead: { since: number; command?: boolean; ms?: number } | undefined
  let commandBatches = 0, commandLeadMs = 0, longestCommandLeadMs = 0
  function spans(type: string) {
    if (type === 'command_execution') return [all, command, both]
    if (type === 'mcp_tool_call') return [all, mcp, both]
    return [all]
  }
  function discard(type: string) {
    unmatched++
    lead = undefined
    batch = undefined
    for (const span of spans(type)) span.discard()
  }
  function closeBatch() {
    if (batch && !active.size && lead?.ms !== undefined) {
      commandBatches++
      commandLeadMs += lead.ms
      longestCommandLeadMs = Math.max(longestCommandLeadMs, lead.ms)
    }
    lead = undefined
    stats.batches++
    if (!batch || active.size || (!batch.other && !batch.read && !batch.post)) stats.unclassifiedBatches++
    else if (!batch.read && !batch.post) stats.otherBatches++
    else if (batch.other) stats.mixedBatches++
    else {
      stats.mailOnlyBatches++
      if (!batch.post) stats.readOnlyBatches++
    }
    batch = undefined
  }
  let usage: Record<string, number> | undefined
  const context = contextMeter(checkpoint)
  function capture(counters: Record<string, number>) {
    const valid = fields.filter(k => Number.isSafeInteger(counters[k]) && counters[k] >= 0)
    usage = valid.length ? Object.fromEntries(valid.map(k => [k, counters[k]])) : undefined
  }
  return {
    sample: context.sample,
    // A single envelope arrives on exit. It has no separate completion clock.
    envelope: capture,
    launch() { start = clock() },
    spawned() { spawned = clock() - start },
    observe(event: unknown) {
      if (!event || typeof event !== 'object') return
      const { type, item, usage: counters } = event as {
        type?: string; item?: Item; usage?: Record<string, number>
      }
      const at = clock() - start
      if (type === 'thread.started') thread ??= at
      if (type === 'turn.completed') {
        completed = at
        if (counters) capture(counters)
      }
      if (!item?.type || (type !== 'item.started' && type !== 'item.completed')) return
      const tool = tools.has(item.type)
      if (tool || item.type === 'agent_message') first ??= at
      if (!tool) {
        if (!['agent_message', 'reasoning', 'todo_list'].includes(item.type)) batch = undefined
        return
      }
      if (typeof item.id !== 'string' || !item.id) return discard(item.type)
      const before = active.get(item.id)
      if (type === 'item.started') {
        action ??= at
        if (item.type === 'command_execution') firstCommandMs ??= at
        if (before) {
          active.delete(item.id)
          discard(before.type)
          return discard(item.type)
        }
        if (item.type === 'tool_call') {
          batch = active.size ? undefined : { read: false, post: false, other: false }
          lead = batch ? { since: at } : undefined
        } else if (lead && !lead.command && item.type === 'command_execution') {
          lead.command = true
          if (active.size === 1) lead.ms = at - lead.since
        }
        active.set(item.id, { type: item.type, mail: mail(item) })
        for (const span of spans(item.type)) span.begin(at)
        return
      }
      active.delete(item.id)
      if (before?.type !== item.type) {
        if (before) discard(before.type)
        return discard(item.type)
      }
      calls++
      for (const span of spans(item.type)) span.end(at)
      if (item.type === 'tool_call') return closeBatch()
      if (lead && !lead.command) lead.since = at
      const kind = mail(item)
      const category = before.mail && kind && before.mail !== kind ? undefined : before.mail ?? kind
      if (!category) batch = undefined
      else if (batch) batch[category] = true
      const failed = item.status === 'failed' || (item.type === 'mcp_tool_call' &&
        (item.result?.isError === true || item.result?.is_error === true))
      if (item.type === 'command_execution') {
        stats.commands++
        if (failed || (Number.isSafeInteger(item.exit_code) && item.exit_code !== 0)) stats.commandFailures++
      } else if (item.type === 'file_change') {
        stats.fileChanges++
        if (failed) stats.fileChangeFailures++
      } else if (item.type === 'mcp_tool_call') {
        stats.mcpCalls++
        if (failed) stats.mcpFailures++
        if (category === 'post') {
          stats.posts++
          if (failed) stats.postFailures++
        } else if (category === 'read') {
          stats.reads++
          if (failed) stats.readFailures++
        }
      }
    },
    finish(detailed = false) {
      const elapsedMs = clock() - start
      return {
        prepareMs: start - received, spawnMs: spawned, threadMs: thread, firstItemMs: first,
        firstToolMs: action, completedMs: completed, elapsedMs, usage,
        ...(detailed ? context.summary(usage) : {}),
        pairedToolItems: calls, openToolItems: active.size, toolUnionMs: all.elapsed(),
        drainMs: completed === undefined ? undefined : elapsedMs - completed,
        ...(detailed && (calls || unmatched || active.size) ? { toolStats: {
          ...stats, unmatchedEvents: unmatched + active.size, firstCommandMs,
          ...(commandBatches ? { commandBatches, commandLeadMs, longestCommandLeadMs } : {}),
          commandUnionMs: command.elapsed(), mcpUnionMs: mcp.elapsed(), commandMcpUnionMs: both.elapsed(),
        } } : {}),
      }
    },
  }
}
