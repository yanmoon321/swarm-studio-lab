import { useCallback, useState, useEffect, useRef } from 'react'
import type { Command, Entry, Summary } from './protocol'
export type Post = Extract<Entry, { type: 'post' }>
type Work = Extract<Entry, { type: 'work' }>
export type Member = {
  name: string
  provider: string
  model?: string | null
  effort?: string | null
  nextModel?: string
  files: string[]
  state: 'active' | 'idle' | 'blocked' | 'waiting' | 'paused' | 'removed' | 'done'
  activity?: Work['kind']
  file?: string
  detail?: string
  task?: string
  events: Work[]
  peers: string[]
  transition?: 'pause' | 'remove'
  pausedAt?: Member['state']
  seen?: number
  claimed?: number
}
type Capabilities = { live: boolean; retry: boolean; restore: boolean }
const api = '/api/v1/'
const readonlyCaps: Capabilities = { live: false, retry: false, restore: false }
async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(api + endpoint, { cache: 'no-store', redirect: 'error', ...options })
  if (!response.ok) {
    const reason = await response.json().catch(() => ({}))
    throw Error(reason.error || '请求失败 (' + response.status + ')')
  }
  return response.json()
}
export async function command(run: string, payload: Omit<Command, 'id'>, requestId: string) {
  const { token } = await request<{ token: string }>('session')
  return request<{ ok: boolean; run: string }>('runs/' + encodeURIComponent(run) + '/commands', {
    method: 'POST',
    headers: { 'X-Swarm-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, id: requestId }),
  })
}
export function useStudio() {
  const [runs, setRuns] = useState<Summary[]>([])
  const [choice, select] = useState(() =>
    new URLSearchParams(location.search).get('demo') === '1' ? 'demo' : '',
  )
  const [data, setData] = useState<Entry[]>([])
  const [connected, connect] = useState(false)
  const [problem, setProblem] = useState('')
  const [revision, refresh] = useState(0)
  const [caps, setCaps] = useState<{ run: string; phase: string; value: Capabilities }>()
  // A turn can start between the snapshot read and the browser receiving it.
  const highWater = useRef(new Map<string, number>())
  const id = choice || runs[0]?.id || 'demo'
  const rows = data[0]?.run === id ? data : []
  const type = rows.at(-1)?.type
  const phase = !type ? 'loading' : type === 'done' || type === 'failed' ? type : 'running'
  const sync = useCallback(() => refresh((v) => v + 1), [])
  useEffect(() => {
    const es = new EventSource(api + 'events')
    es.onerror = () => connect(false)
    es.addEventListener('sync', () => {
      highWater.current.clear()
      connect(true)
      sync()
    })
    es.addEventListener('entry', (event) => {
      const row = JSON.parse(event.data) as Entry
      const previous = highWater.current.get(row.run) ?? 0
      if (row.seq <= previous) return
      highWater.current.set(row.run, row.seq)
      if (row.type === 'start' || row.type === 'done' || row.type === 'failed' || row.seq === 2) sync()
      setData((prev) => {
        if (prev[0]?.run !== row.run || prev.length >= row.seq) return prev
        if (prev.length + 1 !== row.seq) {
          queueMicrotask(sync)
          return prev
        }
        return [...prev, row]
      })
    })
    return () => es.close()
  }, [sync])
  useEffect(() => {
    const ac = new AbortController()
    request<Summary[]>('runs', { signal: ac.signal })
      .then((list) => {
        if (!ac.signal.aborted) setRuns(list)
      })
      .catch(() => {
        if (!ac.signal.aborted) setProblem('会话列表读取失败')
      })
    return () => ac.abort()
  }, [revision])
  useEffect(() => {
    const ac = new AbortController()
    request<Entry[]>('runs/' + encodeURIComponent(id), { signal: ac.signal })
      .then((incoming) => {
        if (ac.signal.aborted) return
        if ((highWater.current.get(id) ?? 0) > incoming.length) {
          sync()
          return
        }
        setProblem('')
        setData((prev) => (prev[0]?.run === id && prev.length > incoming.length ? prev : incoming))
      })
      .catch(() => {
        if (!ac.signal.aborted) setProblem('会话读取失败')
      })
    return () => ac.abort()
  }, [id, revision, sync])
  useEffect(() => {
    if (id === 'demo' || phase === 'loading' || !connected) return
    const ac = new AbortController()
    let timer: number | undefined
    const fetchCaps = async () => {
      try {
        const value = await request<Capabilities>('runs/' + encodeURIComponent(id) + '/capabilities', {
          signal: ac.signal,
        })
        if (ac.signal.aborted) return
        setCaps({ run: id, phase, value })
        if (phase === 'running' && !value.live) timer = window.setTimeout(fetchCaps, 2500)
      } catch {
        if (!ac.signal.aborted) {
          setCaps(undefined)
          if (phase === 'running') timer = window.setTimeout(fetchCaps, 5000)
        }
      }
    }
    fetchCaps()
    return () => {
      ac.abort()
      window.clearTimeout(timer)
    }
  }, [id, phase, connected])
  const capabilities = caps?.run === id && caps.phase === phase && connected ? caps.value : readonlyCaps
  // An engaged reader should never follow another run or send to a different team.
  const pin = useCallback(() => select(id), [id])
  return { runs, select, id, rows, connected, pin, capabilities, phase, problem, sync }
}

export function members(rows: Entry[]) {
  const map = new Map<string, Member>()
  function get(name: string) {
    if (!map.has(name))
      map.set(name, { name, provider: '', state: 'waiting', files: [], events: [], peers: [] })
    return map.get(name)!
  }
  const lead = get('coordinator')
  for (const e of rows) {
    switch (e.type) {
      case 'start':
        lead.model = e.model
        lead.effort = e.effort
        break
      case 'active':
        get(e.name).claimed = e.seq
        Object.assign(get(e.name), {
          provider: e.provider,
          model: e.model,
          effort: e.effort,
          nextModel: undefined,
          state: 'active',
          activity: e.name === 'verifier' ? 'review' : undefined,
          file: undefined,
          detail: undefined,
        })
        break
      case 'seen':
        get(e.name).seen = e.through
        break
      case 'idle': {
        const m = get(e.name)
        m.state =
          m.transition === 'pause'
            ? 'paused'
            : m.transition === 'remove'
              ? 'removed'
              : e.blocked
                ? 'blocked'
                : 'idle'
        m.transition = undefined
        if (!e.blocked) {
          m.activity = undefined
          m.detail = undefined
          m.file = undefined
        }
        break
      }
      case 'receipt':
        Object.assign(get(e.name), { provider: e.provider, files: e.files })
        break
      case 'post': {
        if (e.from === 'user' && !e.to.length && !lead.task) lead.task = e.message
        if (e.from === 'user' && e.replyTo)
          for (const name of e.to) {
            const m = map.get(name)
            if (m?.activity === 'waiting') {
              m.activity = undefined
              m.detail = undefined
            }
          }
        if (e.from === 'coordinator') {
          for (const dest of e.to) {
            if (['all', 'user', 'monitor'].includes(dest)) continue
            const m = get(dest)
            if (!m.task || e.intent === 'assign')
              m.task = e.message
                .replace(/^平台\s+\S+。(?:开发|只读)?\s*/, '')
                .replace(/。仅负责 [^。]+$/, '')
          }
        }
        const author = map.get(e.from)
        if (author)
          for (const dest of e.to) {
            const recipient = map.get(dest)
            if (!recipient || recipient === author) continue
            if (!author.peers.includes(dest)) author.peers.push(dest)
            if (!recipient.peers.includes(author.name)) recipient.peers.push(author.name)
          }
        break
      }
      case 'work': {
        const m = get(e.name)
        m.events.push(e)
        if (e.kind === 'result')
          Object.assign(m, { activity: undefined, file: undefined, detail: undefined })
        else if (e.kind !== 'diff')
          Object.assign(m, { activity: e.kind, file: e.file, detail: e.detail })
        break
      }
      case 'control': {
        if (!e.name) break
        const m = get(e.name)
        switch (e.action) {
          case 'pause':
          case 'remove':
            if (m.state === 'active') m.transition = e.action
            else {
              m.pausedAt = m.state
              m.state = e.action === 'pause' ? 'paused' : 'removed'
            }
            break
          case 'resume':
            if (m.state === 'paused') m.state = m.pausedAt ?? 'idle'
            m.transition = undefined
            break
          case 'model':
            m.nextModel = e.value
            break
          case 'add':
            m.task = e.value
            break
        }
        break
      }
      case 'failed':
        for (const m of map.values()) if (m.state === 'active') m.state = 'blocked'
        break
      case 'done':
        for (const m of map.values()) if (m.state !== 'removed') m.state = 'done'
        break
    }
  }
  return Array.from(map.values())
}
const label = (map: Record<string, string>, key: string) => (Object.hasOwn(map, key) ? map[key] : key)
export const title = (n: string, demo: boolean) =>
  label(
    {
      coordinator: '协调者',
      verifier: '验收',
      user: '你',
      all: '全体',
      monitor: '监控',
      ...(demo
        ? {
            frontend: '前端开发',
            backend: '接口开发',
            tests: '测试工程',
            performance: '性能优化',
            docs: '文档编写',
            review: '代码审查',
          }
        : {}),
    },
    n,
  )
export const platform = (n: string) =>
  label(
    {
      agy: 'Antigravity',
      codex: 'Codex',
      claude: 'Claude',
      gemini: 'Gemini',
      opencode: 'OpenCode',
      qwen: 'Qwen',
      kiro: 'Kiro',
      copilot: 'Copilot',
      cursor: 'Cursor',
    },
    n,
  )
export const elapsed = (ms: number) =>
  [Math.floor(ms / 60000), Math.floor(ms / 1000) % 60].map((x) => String(x).padStart(2, '0')).join(':')
export const at = (row: Entry) => Date.parse(row.time)
