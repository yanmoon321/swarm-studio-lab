// Positions are relative to the visible room, including the annex below it.
const seats = [
  [50, 62],
  [18, 37],
  [82, 37],
  [18, 87],
  [82, 87],
  [18, 62],
  [82, 62],
  [50, 87],
]
export const base = (i) => seats[i] ?? [i % 2 ? 82 : 18, 114 + Math.floor((i - 8) / 2) * 35]
export const clamp = (n, a, b) => Math.min(b, Math.max(a, n))
const lead = 'coordinator'
const actions = {
  assign: '派发',
  question: '提问',
  handoff: '交接',
  review: '验收',
  return: '回传',
  request: '请求',
}
const controls = { resume: '唤醒', add: '加入', model: '切换', retry: '复验', restore: '恢复' }
const seenBefore = (events, i) => {
  for (let n = i - 1; n >= 0; n--)
    if (events[n].type === 'active' && events[n].name === events[i].name) return true
  return false
}

export function describe(events, i, team) {
  const e = events[i]
  const local = (label, name) => [{ label, from: name, to: name }]
  switch (e.type) {
    case 'start':
      return local('启动', lead)
    case 'receipt':
      return local('分工', e.name)
    case 'control':
      return controls[e.action] ? local(controls[e.action], e.name) : []
    case 'active': {
      const label =
        e.name === lead
          ? '拆分'
          : e.name === 'verifier'
            ? seenBefore(events, i)
              ? '复验'
              : '验收'
            : seenBefore(events, i)
              ? '唤醒'
              : '领取'
      return local(label, e.name)
    }
    case 'idle':
      return local(e.blocked ? '阻塞' : '本轮完成', e.name)
    case 'done':
      return local(e.status === 'review' ? '待复查' : '通过', lead)
    case 'failed':
      return local('中断', lead)
    case 'post': {
      if (e.from === 'user') return local('接收目标', e.to[0] || lead)
      if (e.from === 'monitor') return []
      // Only an actual transfer warrants a trip. The board still shows all posts.
      if (e.intent === 'info' || e.intent === 'reply') return []
      const recipients = e.to.includes('all')
        ? team.map((m) => m.name).filter((n) => ![lead, 'verifier', e.from].includes(n))
        : e.to
      const label =
        e.from === 'verifier' && e.intent === 'request'
          ? '返工'
          : actions[e.intent] || (e.from === lead ? '派发' : e.from === 'verifier' ? '返工' : '发信')
      if (!e.to.length && (!e.intent || e.intent === 'return') && e.from !== lead)
        return [{ from: e.from, to: lead, label: '回传' }]
      return recipients.map((to) => ({ label, from: e.from, to }))
    }
    default:
      return []
  }
}

export function activity(m) {
  if (m.state === 'done' || m.state === 'paused') return m.state
  if (m.state === 'blocked')
    return ['waiting', 'approval', 'error'].includes(m.activity) ? m.activity : 'blocked'
  if (m.state !== 'active') return m.state
  if (m.activity === 'diff') return 'read'
  if (m.activity === 'result') return 'active'
  return m.activity || (m.name === 'verifier' ? 'review' : 'active')
}

export function connections(posts, focus, team) {
  const links = new Map()
  if (!focus) return links
  const add = (name, side) => {
    if (name !== focus) links.set(name, (links.get(name) || 0) | side)
  }
  for (const post of posts) {
    if (post.from === focus) {
      for (const name of post.to) {
        if (name === 'all')
          team.filter((m) => ![lead, 'verifier'].includes(m.name)).forEach((m) => add(m.name, 2))
        else add(name, 2)
      }
    } else if (
      post.to.includes(focus) ||
      (!['verifier', lead].includes(focus) && post.to.includes('all'))
    )
      add(post.from, 1)
  }
  return links
}

// Pick one lane per pair; keep the middle aisle clear of the seated members.
function pair(a, b, occupied, parallel) {
  const [x, y] = base(a.seat),
    [u, v] = base(b.seat)
  const same = x === u
  const sign = same ? (x <= 50 ? -1 : 1) : Math.sign(x - u)
  let cx = (x + u) / 2,
    cy = (y + v) / 2
  if (same) {
    cx = x === 50 ? 50 : x < 50 ? 31 : 69
    cy = x === 50 ? 74 : Math.min(y, v)
  } else if (Math.min(y, v) === 37) {
    cy = 37
    cx = x + u === 100 ? 50 : x + u < 100 ? 41 : 59
  } else if (cx === 50) cy = Math.max(y, v) > 87 ? Math.max(y, v) : 37
  // A second crossing exchange can have exactly the same midpoint. Prefer
  // one of its home rows when the original spot would cover another actor.
  const spots = [[cx, cy]]
  if (parallel && cx === 50 && cy === 37) spots.unshift([30, 37], [70, 37])
  for (const row of new Set([y, v, 37, 62, 87])) {
    for (const col of [50, 30, 70]) spots.push([col, row])
  }
  const [mx, my] =
    spots.find(([sx, sy]) =>
      occupied.every(([ox, oy]) => Math.abs(oy - sy) >= 22 || Math.abs(ox - sx) >= 29),
    ) || spots[0]
  return [
    [mx + sign * 7, my],
    [mx - sign * 7, my],
  ]
}

// The central and annex seats use their own row, so no two members of a
// newly dispatched group compete for the same point even for large teams.
function gather(people, discussion) {
  if (discussion) {
    // A discussion fits in the space between both top desks. Put the more
    // distant member in the centre when two people start on the same side.
    const byX = [...people].sort((a, b) => {
      const [x, y] = base(a.seat),
        [u, v] = base(b.seat)
      return x - u || (x <= 50 ? y - v : v - y)
    })
    return people.map((m) => [36 + 14 * byX.indexOf(m), 37])
  }
  return people.map((m) => {
    const [x, y] = base(m.seat)
    if (x === 50) return [x, y === 62 ? 60 : y - 1]
    const inset = y === 37 ? 19 : 13
    return [x < 50 ? x + inset : x - inset, y]
  })
}

export function planMoves(team, entries) {
  const available = new Map(
    team.filter((m) => m.state !== 'removed' && m.state !== 'paused').map((m) => [m.name, m]),
  )
  const local = new Map(),
    groups = []
  for (const edge of entries) {
    const { from, to, label } = edge
    if (!available.has(from)) continue
    if (!available.has(to)) continue
    if (from === to) {
      local.set(from, label)
      continue
    }
    // Merge connected exchanges in the same burst. A sending coordinator
    // participates in one group rather than serialising its recipients.
    let group
    for (let i = groups.length - 1; i >= 0; i--) {
      const other = groups[i]
      if (!other.names.has(from) && !other.names.has(to)) continue
      if (!group) group = other
      else {
        for (const name of other.names) group.names.add(name)
        group.edges.push(...other.edges)
      }
      groups.splice(i, 1)
    }
    if (!group) group = { names: new Set(), edges: [] }
    group.names.add(from)
    group.names.add(to)
    group.edges.push(edge)
    groups.push(group)
  }
  const moves = []
  const occupied = team
    .filter((m) => m.state !== 'removed' && !groups.some((g) => g.names.has(m.name)))
    .map((m) => base(m.seat))
  for (const group of groups.sort((a, b) => b.names.size - a.names.size)) {
    const people = [...group.names].map((name) => available.get(name))
    const shared = people.length > 2
    const latest = group.edges.at(-1)
    const dispatch = group.edges.every((e) => e.label === '派发')
    const discussion = people.length === 3 && !dispatch && groups.length === 1
    const targets = shared ? gather(people, discussion) : pair(...people, occupied, groups.length > 1)
    occupied.push(...targets)
    for (const [i, m] of people.entries()) {
      const name = m.name
      const receive = group.edges.some((e) => e.to === name)
      const action = dispatch ? (receive ? '领取' : '派发') : shared ? '讨论' : latest.label
      moves.push({
        name,
        action,
        origin: base(m.seat),
        dest: targets[i],
        direction: shared ? Math.sign(50 - targets[i][0]) : Math.sign(targets[1 - i][0] - targets[i][0]),
        receive,
        shared,
        spread: discussion ? 5.2 : 0,
        sameColumn: !shared && base(people[0].seat)[0] === base(people[1].seat)[0],
        give: !shared && latest.from === name,
      })
      local.delete(name)
    }
  }
  for (const [name, action] of local) {
    const [x, y] = base(available.get(name).seat)
    const dx = x > 50 ? -1 : 1
    moves.push({
      name,
      action,
      origin: [x, y],
      dest: [x + dx * 3.6, y - 1],
      direction: dx,
      receive: true,
      solo: true,
    })
  }
  return moves
}

export function frameAt(move, t) {
  const {
    origin: [x, y],
    dest: [u, v],
    sameColumn,
  } = move
  const p = Math.max(0, Math.min(1, t / 0.35, (1 - t) / 0.35))
  const across = sameColumn ? 1 - (1 - p) ** 3 : p
  const along = sameColumn ? p ** 3 : p
  const far = Math.abs(y - v) > 26 && x !== 50
  const lane = x < 50 ? 34 : 66
  const left = far
    ? p < 0.2
      ? x + (lane - x) * p * 5
      : p > 0.8
        ? lane + (u - lane) * (p - 0.8) * 5
        : lane
    : x + (u - x) * across
  const top = y + (v - y) * (far ? clamp((p - 0.2) / 0.6, 0, 1) : along)
  return {
    x: left,
    y: top,
    walking: p < 1 && t < 1 && (x !== u || y !== v),
    offset: -move.direction * (move.shared || move.solo ? move.spread || 0 : 3.2) * across,
  }
}
