import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { assertTool, boardTools, candidateTool, postTool, readTool } from './swarm-tools.js'
import { workerId } from './actor.js'
import { proofChannel, type ProofReceiver } from './swarm-channel.js'
import { safeMessage } from './swarm-work.js'

// Only declarations belonging to this per-turn URL get pre-approved.
function channelArgs(url: string, tools: readonly { name: string }[], timeout?: number) {
  return [
    '-c', 'mcp_servers.aw_swarm.url="' + url + '"',
    '-c', 'mcp_servers.aw_swarm.required=true',
    ...(timeout === undefined ? [] : ['-c', 'mcp_servers.aw_swarm.tool_timeout_sec=' + timeout]),
    ...tools.flatMap(t => ['-c', 'mcp_servers.aw_swarm.tools.' + t.name + '.approval_mode="approve"']),
  ]
}

// Shell-capable CLIs can use the same turn-scoped MCP endpoint without
// registering a server in user settings or putting its key in a prompt.
export async function memberMail(action: string, args: string[]): Promise<void> {
  const assertion = action === 'swarm-assert'
  const url = assertion ? process.env.AGENT_WORKFLOW_ASSERT_URL : process.env.AGENT_WORKFLOW_SWARM_URL
  if (!workerId() || !url || !(assertion
    ? process.env.AGENT_WORKFLOW_SWARM_MEMBER === 'verifier' && /^http:\/\/127\.0\.0\.1:\d+\/candidate\/[a-f0-9-]{36}$/.test(url)
    : /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36}$/.test(url)))
    throw Error('仅活动的 Swarm 工作成员可以收发消息')
  const post = action === 'swarm-post'
  // The message itself can be "--read-peers". Validate the entire suffix
  // before posting, then run both ordinary commands with independent receipts.
  const tail = post ? args.indexOf('--read-peers', 2) : -1
  if (tail >= 0) {
    const list = args[tail + 1] ?? ''
    const raw = list.split(',')
    const names = raw.map(n => n.replace(/^@/, ''))
    const reserved = ['all', 'coordinator', 'verifier', 'monitor', 'user', process.env.AGENT_WORKFLOW_SWARM_MEMBER]
    if (args.length !== tail + 2 || raw.length > 5 || new Set(names).size !== names.length ||
        names.some(n => !/^[a-z][a-z0-9_-]{0,31}$/.test(n) || reserved.includes(n)))
      throw Error('--read-peers 须指定 1 到 5 个不重复的其他成员名，用逗号分隔')
    await memberMail(action, args.slice(0, tail))
    try {
      await memberMail('swarm-read', ['--peers', list])
    } catch (error) {
      throw Error('消息已提交，勿重复发送。读取同伴消息失败：' + (error instanceof Error ? error.message : String(error)))
    }
    return
  }
  const replyTo = post && args[3] !== undefined ? Number(args[3]) : undefined
  if (replyTo !== undefined && (!/^[1-9]\d*$/.test(args[3]) || !Number.isSafeInteger(replyTo)))
    throw Error('回复序号须为有效正整数')
  const waitForUser = !post && args.includes('--wait')
  const full = !post && args.includes('--all')
  const peers = !post && args[0] === '--peers'
  if (assertion ? args.length !== 1 || !args[0] : post ? args.length < 2 || args.length > 4
    : peers ? args.length !== 2 || !args[1] || args[1].startsWith('--')
    : args.length !== Number(waitForUser) + Number(full))
    throw Error('swarm-read [--wait] [--all] 或 swarm-read --peers 成员名,成员名 或 swarm-post 成员名,成员名 "消息" [意图 [回复序号]] [--read-peers 成员名,成员名]')
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: assertion ? assertTool.name : post ? postTool.name : readTool.name,
        arguments: assertion ? { json:args[0].startsWith('uri:') ? decodeURIComponent(args[0].slice(4)) : args[0] } : post
          ? {
              to: args[0] ? args[0].split(',') : [],
              message: args[1],
              intent: args[2],
              replyTo,
            }
          : { waitForUser, full, waitForPeers: peers ? args[1].split(',') : undefined },
      },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(assertion ? 70000 : waitForUser ? 35000 : 5000),
  })
  if (!response.ok) throw Error('本轮消息通道已关闭')
  const { result } = (await response.json()) as {
    result?: { isError?: boolean; content: { text: string }[] }
  }
  if (!result || result.isError) throw Error(result?.content[0]?.text ?? '消息服务异常')
  console.log(result.content[0].text)
  for (const extra of result.content.slice(1)) console.error(extra.text)
}

// Each live turn gets a different local capability. No global Codex config or background service.
type Post = { from: string; to: string[]; seq?: number }
type Inbox<T> = {
  remember(to: string[], intent: string, replyTo: number | null | undefined, message: string): void
  pending?(replyTo: number, seen: number): number | undefined
  render(posts: readonly T[]): unknown
}
export async function mailbox<T extends Post>(
  send: (payload: object) => void,
  posts: T[],
  onRead?: (name: string, through: number) => string | undefined,
  project?: (post: T) => unknown,
) {
  const turns = new Map<
    string,
    { id: number; name: string; remaining: number; seen: number; inbox?: Inbox<T>; tools: ReturnType<typeof boardTools>; reminded?: boolean;
      reading?: boolean; wake?: (post?: Post) => void; delivered: number; checkpoint?: () => void }
  >()
  const delivered = (p: Post, name: string) => p.to.includes(name) || p.to.includes('all')
  const addressed = (p: Post, name: string) =>
    p.from === 'user' && (delivered(p, name) || p.to.includes('coordinator'))
  const members = new Set<string>()
  type Channel = {
    read?: (signal: AbortSignal) => Promise<string>
    submit?: (json:string, signal:AbortSignal) => Promise<string>
    outstanding: number
  }
  const candidates = new Map<string, Channel>()
  const proofs = new Map<string, ReturnType<typeof proofChannel>>()
  const http = createServer(async (req, res) => {
    const key = req.url ?? ''
    const turn = turns.get(key)
    const proof = proofs.get(key)
    const candidate = candidates.get(key)
    if ((!turn && !proof && !candidate) || req.headers.origin !== undefined || req.headers.host !== address || req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    if (proof) return proof.accept(req, res)
    const server = new McpServer({ name: 'aw_swarm', version: '1.0.0' })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    const result = (text: string) => ({ content: [{ type: 'text' as const, text }] })
    if (candidate) {
      const read = candidate.read, submit = candidate.submit
      if (read) server.registerTool(candidateTool.name, candidateTool, async (_args, { signal }) => {
        const disconnect = new AbortController()
        res.once('close', () => disconnect.abort())
        const packet = await read(AbortSignal.any([signal, disconnect.signal]))
        if (!candidates.has(key)) throw Error('本轮已结束')
        return result(packet)
      })
      if (submit) server.registerTool(assertTool.name, assertTool, async ({ json }, {signal}) => {
        if (!candidates.has(key)) throw Error('本轮已结束')
        const disconnect = new AbortController()
        res.once('close', () => disconnect.abort())
        candidate.outstanding++
        const text = await submit(json,AbortSignal.any([signal,disconnect.signal]))
        if (!candidates.has(key)) throw Error('本轮已结束')
        res.once('finish', () => { if (res.statusCode === 200) candidate.outstanding-- })
        return result(text)
      })
    } else if (turn) {
      const [post, read] = turn.tools
      server.registerTool(post.name, post,
        ({ to, message, intent = 'info', replyTo }) => {
          message = message.trim()
          if (!message) throw Error('消息不能为空')
          if (!turns.has(key) || turn.remaining <= 0) throw Error('本轮已结束或消息已达上限')
          const names = [...new Set(to.map((n) => n.replace(/^@/, '')))]
          if (replyTo != null && !posts.some((p) => p.seq === replyTo))
            throw Error('回复序号不存在，请核对消息板')
          if (names.some((n) => n === turn.name || (n !== 'all' && !members.has(n))))
            throw Error('可点名的其他成员 ' + [...members].filter((n) => n !== turn.name).join(', '))
          const body = safeMessage(message)
          if ([...body].length > 8000) throw Error('敏感信息遮罩后超过消息板上限，请移除敏感内容并精简')
          const pending = replyTo == null ? undefined : turn.inbox?.pending?.(replyTo, turn.seen)
          turn.remaining--
          send({ id: turn.id, post: { to: names, message: body, blocked: false, intent, replyTo } })
          if (body === message) turn.inbox?.remember(names, intent, replyTo, body)
          const receipt = body === message.replaceAll('\r\n', '\n') ? '已提交' : '已提交，疑似敏感内容已隐藏'
          return result(pending ? receipt + '。相关修订 #' + pending + ' 未读，勿重发，用 swarm_read 核对。' : receipt)
        },
      )
      server.registerTool(read.name, read,
        async ({ waitForUser, waitForPeers, full }, { signal }) => {
          const closed = () => !turns.has(key) || res.destroyed || signal.aborted
          if (closed()) throw Error('本轮已结束')
          if (turn.reading) throw Error('已有一个读取请求在等待')
          const peers = waitForPeers && new Set(waitForPeers.map(n => n.replace(/^@/, '')))
          if (peers && waitForPeers) {
            if (waitForUser || full) throw Error('waitForPeers 不可与 waitForUser 或 full 同用')
            if (peers.size !== waitForPeers.length || peers.has(turn.name) || [...peers].some(n => !members.has(n)))
              throw Error('waitForPeers 须指定不重复的其他在场成员')
          }
          turn.reading = true
          res.once('close', () => { delete turn.reading })
          if (waitForUser || peers) {
            // Only an actual unread delivery to this member counts. A user
            // intervention always wins, even when some peers have yet to reply.
            const ready = (p: Post) => {
              if (addressed(p, turn.name)) return true
              if (!peers || !delivered(p, turn.name)) return false
              peers.delete(p.from)
              return peers.size === 0
            }
            if (!posts.slice(turn.seen).some(ready)) {
              const waiting = new Promise<void>((resolve) => {
                const finish = () => {
                  clearTimeout(timer)
                  res.off('close', finish)
                  signal.removeEventListener('abort', finish)
                  delete turn.wake
                  resolve()
                }
                const timer = setTimeout(finish, peers ? 2800 : 30000)
                turn.wake = post => { if (!post || ready(post)) finish() }
                res.once('close', finish)
                signal.addEventListener('abort', finish)
              })
              send({ id: turn.id, work: { kind: 'waiting', detail: peers ? '等待同伴消息' : '等待用户回复' } })
              await waiting
              if (closed()) {
                if (turns.has(key)) send({ id: turn.id, work: { kind: 'result', detail: '读取已取消' } })
                throw Error('本轮已结束')
              }
              const user = posts.slice(turn.seen).some(p => addressed(p, turn.name))
              const detail = user ? '已收到用户回复' : !peers ? '暂未收到用户回复' :
                peers.size ? '本次未收齐同伴消息' : '已收到指定同伴消息'
              send({ id: turn.id, work: { kind: 'result', detail } })
            }
          }
          const end = posts.length
          const updates = full ? posts : posts.slice(turn.seen)
          const through = posts.at(-1)?.seq
          const reminder = through === undefined ? undefined : onRead?.(turn.name, through)
          const body = full ? updates : turn.inbox ? turn.inbox.render(updates) : project ? updates.map(project) : updates
          const response = result(JSON.stringify(body))
          if (reminder && !turn.reminded) response.content.push({ type: 'text', text: reminder })
          // An explicit final read can legitimately have no new posts. Keep the
          // exact prefix frozen until the response flushes; a cancelled read
          // must not consume a pending mention or advance the next cursor.
          if (turn.seen < end || reminder !== undefined) {
            res.once('finish', () => {
              if (closed() || res.statusCode !== 200) return
              turn.seen = end
              if (reminder) turn.reminded = true
              if (through !== undefined) {
                turn.delivered++
                turn.checkpoint?.()
              }
              send({ id: turn.id, seen: end })
            })
          }
          return response
        },
      )
    }
    res.once('close', () => {
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const addr = http.address()
  if (!addr || typeof addr === 'string') throw Error('Swarm 消息服务启动失败')
  const address = '127.0.0.1:' + addr.port
  return {
    members,
    openCandidate(read: Channel['read'], timeout: number, submit?: Channel['submit']) {
      if (!read && !submit) throw Error('缺少验收通道')
      const key = '/candidate/' + randomUUID()
      const channel = {read,submit,outstanding:0}
      candidates.set(key, channel)
      const url = 'http://' + address + key
      const tools = [...(read ? [candidateTool] : []), ...(submit ? [assertTool] : [])]
      return {
        url, tools, args: channelArgs(url, tools, timeout),
        assertDelivered() {
          if (channel.outstanding) throw Error('独立断言请求未完整返回')
        },
        close() { candidates.delete(key) },
      }
    },
    openProof(receive: ProofReceiver) {
      const key = '/proof/' + randomUUID()
      const proof = proofChannel(receive)
      proofs.set(key, proof)
      return {
        url: 'http://' + address + key,
        assertComplete: proof.assertComplete,
        close() {
          proof.close()
          proofs.delete(key)
        },
      }
    },
    receive(post: T) {
      posts.push(post)
      for (const turn of turns.values()) turn.wake?.(post)
    },
    open(id: number, name: string, inbox?: Inbox<T>, checkpoint?: () => void, initial = posts.length) {
      if (!Number.isSafeInteger(initial) || initial < 0 || initial > posts.length) throw Error('已交付消息前缀无效')
      const key = '/' + randomUUID()
      const tools = boardTools(!!inbox)
      const turn = { id, name, remaining: 16, seen: initial, inbox, tools, delivered: 0, checkpoint }
      turns.set(key, turn)
      const url = 'http://' + address + key
      return {
        get deliveredReads() { return turn.delivered },
        url, tools, args: channelArgs(url, tools),
        close() {
          turns.get(key)?.wake?.()
          turns.delete(key)
        },
      }
    },
    close() {
      for (const turn of turns.values()) turn.wake?.()
      turns.clear()
      candidates.clear()
      for (const proof of proofs.values()) proof.close()
      proofs.clear()
      http.close()
      http.closeAllConnections()
    },
  }
}
