import React, { useRef, useState, useEffect, useLayoutEffect } from 'react'
import { scenes, appendDemoPost } from './demo'
import { platform, title } from './data'
import { activity, base, clamp, connections, describe, frameAt, planMoves } from './motion'
import './motion.css'
export { describe }

export function Brand() {
  return (
    <svg viewBox="0 0 42 40" aria-hidden="true" className="logo">
      {[0, 90, 180, 270].map((a) => (
        <path
          key={a}
          transform={'rotate(' + a + ' 21 20)'}
          fill="#ee6600"
          d="M14 9Q14 2 21 2H27Q33 3 31 10Q30 12 26 12Q21 12 19 17Q14 15 14 9Z"
        />
      ))}
    </svg>
  )
}
function Bench({ member, x, y }) {
  return (
    <svg
      viewBox="0 0 80 59"
      className="bench"
      shapeRendering="crispEdges"
      style={{ ...member.paint, left: x + '%', top: y + '%' }}
      data-state={member.state}
      aria-hidden="true"
    >
      <ellipse cx="40" cy="53" rx="37" ry="5" fill="#78341b" opacity=".25" />
      <path d="M3 32h74v20h-5v4H59v-8H19v8H6v-4H3z" fill="#542413" />
      <path fill="#974820" d="M7 39h11v15H7zm54 0h10v15H61zM16 38h48v8H16z" />
      <path fill="#c57432" d="M8 40h4v13H8zm55 0h4v13h-4z" />
      <path d="M2 32l6-14h64l6 14v7H2z" fill="#542413" />
      <path d="M4 32l6-12h60l6 12z" fill="#f5ae55" />
      <path fill="#bc5c25" d="M4 33h72v4H4z" />
      <path fill="#ffdc80" d="M4 32h72v2H4z" />
      <path d="M36 19h8v6h6v2H30v-2h6z" fill="#502d28" />
      <rect x="19" width="42" height="23" fill="#48232a" rx="2" />
      <rect x="20" y="1" width="40" height="21" fill="#f4c187" rx="1" />
      <path d="M22 3h36v17H22z" fill="#17374b" />
      <g className="code" fill="var(--tint)">
        <path d="M25 6h10v2H25zM29 10h19v2H29zM29 14h9v2h-9z" />
        <path fill="#fcbf62" d="M37 6h5v2h-5zm3 8h13v2H40z" />
      </g>
      <path d="M28 28h24v3H28z" fill="#fff0c4" stroke="#8d452b" />
      <path fill="#874528" d="M55 29h6v2h-6z" />
      <path fill="#864221" d="M7 21h10v7H7z" />
      <path fill="#df7435" d="M8 22h8v5H8z" />
      <path d="M11 22L4 18l-1-6 8 3-1-9 5 4 1 5 5-3-2 7-5 3z" fill="#486524" />
      <path d="M12 18l-7-4 4 5 4 1 4-4-4 1 1-6z" fill="#b7cd4a" />
      <path d="M62 21h11v7H62z" fill="#873825" />
      <path d="M63 22h9v2h-9zM64 25h8v2h-8z" fill="#ffe7a0" />
      <path fill="var(--tint)" d="M62 19h10v2H62z" />
    </svg>
  )
}

const marks = {
  阻塞: '!',
  中断: '!',
  返工: '↺',
  通过: '✓',
  验收: '✓',
  复验: '✓',
  领取: '✓',
  本轮完成: '✓',
  待复查: '?',
  提问: '?',
  请求: '?',
  发信: '···',
  讨论: '···',
  切换: '↺',
}
const statusText = {
  active: '工作中',
  idle: '空闲',
  waiting: '等待',
  paused: '已暂停',
  blocked: '受阻',
  approval: '等授权',
  error: '操作失败',
  done: '已完成',
  read: '阅读',
  write: '编写',
  test: '测试',
  review: '验收',
  run: '运行',
}
const trim = {
  deepseek: [1, 57 / 53, 1, 57 / 53],
  claude: [1, 57 / 55, 1, 57 / 54],
}
function resetActor(el) {
  for (const key of ['--x', '--y', '--z', '--frame', '--facing', '--stance', '--offset'])
    el.style.removeProperty(key)
  el.dataset.walk = 'no'
  el.dataset.action = ''
  el.querySelector('.sign').textContent = ''
  el.querySelector('.handoff').hidden = true
}

function paint(el, move, now, reduced) {
  const elapsed = Math.max(0, now - move.start)
  const t = Math.min(1, elapsed / move.span)
  if (t >= 1) {
    resetActor(el)
    return false
  }
  const { x, y, walking, offset } = frameAt(move, reduced ? 1 : t)
  const sprite = walking ? Math.floor(elapsed / (move.cadence || 112)) % 4 : 0
  const left = walking
    ? t > 0.65
      ? move.dest[0] > move.origin[0]
      : move.dest[0] < move.origin[0]
    : move.direction < 0
  el.dataset.walk = walking ? 'yes' : 'no'
  el.dataset.action = move.action
  el.style.setProperty('--x', x + 'cqw')
  el.style.setProperty('--y', y + 'cqh')
  el.style.setProperty('--z', String(Math.round(y * 10)))
  el.style.setProperty('--offset', offset + 'cqw')
  el.style.setProperty('--facing', left ? '100%' : '0%')
  el.style.setProperty('--frame', (sprite * 100) / 3 + '%')
  el.style.setProperty('--stance', trim[el.dataset.kind]?.[sprite] ?? 1)

  const gem = el.querySelector('.handoff')
  const transfer = move.give && !reduced && t >= 0.35 && t < 0.56
  gem.hidden = !transfer
  if (transfer) {
    const progress = (t - 0.35) / 0.21,
      arc = Math.sin(Math.PI * progress)
    gem.style.transform =
      'translate(-50%,-50%) translate(' +
      move.direction * (3.2 + progress * 7.6) +
      'cqw,' +
      -4 * arc +
      'cqh) scale(' +
      (0.55 + arc * 0.55) +
      ')'
    gem.style.opacity = Math.min(1, arc * 4)
  }
  const signal = reduced || ((move.solo || move.shared ? t > 0.32 : t > 0.55) && t < 0.7)
  const mark = signal && (move.receive || move.shared) ? marks[move.action] || '✦' : ''
  const sign = el.querySelector('.sign')
  if (sign.textContent !== mark) sign.textContent = mark
  return true
}

function useWalking(team, rows, demo, onExchange) {
  const room = useRef(null),
    roster = useRef(team),
    cursor = useRef(0),
    schedule = useRef(null),
    send = useRef(onExchange)
  useLayoutEffect(() => {
    roster.current = team
    send.current = onExchange
  })
  useLayoutEffect(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    const stage = room.current
    const tracks = new Map()
    let frame,
      burstTimer,
      demoTimer,
      exchangeTimer,
      scene = 0,
      burst = []
    function animate(now) {
      frame = undefined
      for (const [name, move] of tracks) {
        if (!move.el.isConnected || !paint(move.el, move, now, reduced.matches)) tracks.delete(name)
      }
      if (tracks.size) frame = requestAnimationFrame(animate)
    }
    function clear() {
      clearTimeout(burstTimer)
      burstTimer = undefined
      burst = []
      for (const move of tracks.values()) resetActor(move.el)
      tracks.clear()
      cancelAnimationFrame(frame)
      frame = undefined
    }
    function start(entries) {
      const members = roster.current
      const now = performance.now()
      for (const move of planMoves(members, entries)) {
        const m = members.find((p) => p.name === move.name)
        const el = stage.querySelector('[data-seat="' + m.seat + '"]')
        if (!el) continue
        const old = tracks.get(move.name)
        // A tool or turn update doesn't interrupt a handoff already in motion.
        if (old && move.solo && !old.solo) continue
        const span = reduced.matches ? 720 : move.solo ? 880 : demo ? 3380 : 2240
        tracks.set(move.name, { ...move, el, start: now, span, cadence: demo ? 145 : 103 })
      }
      if (tracks.size && frame === undefined) frame = requestAnimationFrame(animate)
    }
    function nextScene() {
      const batch = scenes[scene++ % scenes.length]
      start(batch)
      exchangeTimer = setTimeout(
        () => send.current?.((posts) => batch.reduce(appendDemoPost, posts)),
        reduced.matches ? 300 : 1850,
      )
      demoTimer = setTimeout(nextScene, 4000)
    }
    schedule.current = (events, offset) => {
      if (events.at(-1)?.type === 'done' || events.at(-1)?.type === 'failed') {
        clear()
        start(describe(events, events.length - 1, roster.current))
        return
      }
      for (let i = offset; i < events.length; i++) {
        const e = events[i]
        if (e.type === 'control' && ['remove', 'pause'].includes(e.action)) {
          const old = tracks.get(e.name)
          if (old) {
            resetActor(old.el)
            tracks.delete(e.name)
          }
        }
        burst.push(...describe(events, i, roster.current))
      }
      // Coalesce SSE frames for one short window. Never queue behind another journey.
      if (burst.length && burstTimer === undefined) {
        burstTimer = setTimeout(() => {
          burstTimer = undefined
          start(burst)
          burst = []
        }, 100)
      }
    }
    if (demo) demoTimer = setTimeout(nextScene, 220)
    return () => {
      schedule.current = null
      clear()
      clearTimeout(exchangeTimer)
      clearTimeout(demoTimer)
    }
  }, [demo])
  useLayoutEffect(() => {
    if (demo) return
    let offset = cursor.current
    cursor.current = rows.length
    // A fresh snapshot can already contain a complete dispatch burst.
    // Skip history on open and after reconnecting a slow stream.
    if (!offset && ['done', 'failed'].includes(rows.at(-1)?.type)) return
    const recent = Date.now() - 2240
    while (offset < rows.length && Date.parse(rows[offset].time) < recent) offset++
    if (offset >= rows.length) return
    schedule.current?.(rows, offset)
  }, [rows, demo])
  return room
}

function ActivityIcon({ mode }) {
  let art
  switch (mode) {
    case 'read':
      art = (
        <>
          <path fill="#793627" d="M0 6h8v1h4V6h8v12h-8v1H8v-1H0z" />
          <path fill="#ffdf95" d="M1 5h6v1h2v10H7v-1H1zm18 0h-6v1h-2v10h2v-1h6z" />
          <path fill="#fff5c8" d="M1 4h6v1h2v9H7v-1H1zm18 0h-6v1h-2v9h2v-1h6z" />
          <path fill="#bf7541" d="M3 7h4v1H3zm0 3h3v1H3zm10-3h4v1h-4zm0 3h3v1h-3z" />
          <path className="page" fill="#fff9ea" d="M11 6l6-4v9l-6 4z" />
          <path fill="#cc4328" d="M15 11h2v6l-1-1-1 1z" />
        </>
      )
      break
    case 'write':
      art = (
        <>
          <path fill="#66311c" d="M0 10h17v2h2v6H0z" />
          <path fill="#fcbe74" d="M1 11h15v2h2v3H1z" />
          <path fill="#854527" d="M2 12h3v1H2zm4 0h3v1H6zm4 0h3v1h-3zm4 0h2v1h-2zM4 14h10v1H4z" />
          <g className="key-left">
            <path fill="#713918" d="M2 7h5v1h1v5H1V8h1z" />
            <path fill="#ffddac" d="M2 8h4v1h1v3H2z" />
          </g>
          <g className="key-right">
            <path fill="#713918" d="M11 7h5v1h1v5h-7V8h1z" />
            <path fill="#ffe4b9" d="M11 8h4v1h1v3h-5z" />
          </g>
        </>
      )
      break
    case 'test':
      art = (
        <>
          <path fill="#563224" d="M6 3h8v3h-1v4l5 5v3h-1v1H3v-1H2v-3l5-5V6H6z" />
          <path fill="#e5faff" d="M7 4h6v1h-1v6l5 5v1H3v-1l5-5V5H7z" />
          <path fill="#13a67d" d="M4 16l4-4h4l4 4z" />
          <path fill="#7ff1ad" d="M6 14h7v1H6z" />
          <path className="bubbles" fill="#e0fff8" d="M10 11h2v2h-2zM8 6h2v2H8zM12 2h2v2h-2z" />
        </>
      )
      break
    case 'review':
      art = (
        <>
          <path fill="#773e28" d="M1 4h13v15H1z" />
          <path fill="#fff2c3" d="M2 5h11v13H2z" />
          <path fill="#b0754d" d="M4 8h7v1H4zm0 3h7v1H4zm0 3h7v1H4z" />
          <g className="lens">
            <path fill="#694328" d="M8 3h6v1h2v2h1v5h-2v1l5 5-2 2-5-5v-1H8v-1H6v-2H5V6h1V4h2z" />
            <path fill="#94ddea" d="M8 5h6v2h1v3h-2v1H8v-1H7V6h1z" />
            <path fill="#fff" d="M8 6h4v1H9v2H8z" />
          </g>
        </>
      )
      break
    case 'run':
      art = (
        <>
          <path fill="#753a21" d="M1 4h18v14H1z" />
          <path fill="#ffd488" d="M2 5h16v12H2z" />
          <path fill="#223553" d="M3 6h14v9H3z" />
          <path fill="#9eeaa7" d="M5 8h2v1h2v3H7v1H5v-2h2v-1H5z" />
          <path className="cursor" fill="#ffe478" d="M10 12h5v1h-5z" />
        </>
      )
      break
    case 'approval':
      art = (
        <>
          <path fill="#ffd976" d="M7 2h6v2h2v6h-2V5h-2V4H9v1H7v6H5V4h2zM3 9h14v9H3z" />
          <path fill="#864729" d="M9 11h2v4H9z" />
        </>
      )
      break
    case 'paused':
      art = <path fill="#fff4bd" d="M4 4h4v12H4zm8 0h4v12h-4z" />
      break
    case 'waiting':
      art = (
        <>
          <path
            fill="#fff3bc"
            d="M4 2h12v2h-1v3l-3 3 3 3v3h1v2H4v-2h1v-3l3-3-3-3V4H4zm3 2v3l3 3 3-3V4zm0 12h6v-2l-3-3-3 3z"
          />
          <path fill="#ffb437" d="M7 6h6l-3 3zM7 16l3-3 3 3z" />
        </>
      )
      break
    case 'error':
    case 'blocked':
      art = <path fill="#fff5de" d="M8 3h4v9H8zm0 11h4v3H8z" />
      break
    case 'done':
      art = <path fill="#f6ffdc" d="M2 10l2-2 4 4 8-8 2 2-10 10z" />
      break
    default:
      return null
  }
  return (
    <svg className="activity-glyph" aria-hidden="true" viewBox="0 0 20 20" shapeRendering="crispEdges">
      {art}
    </svg>
  )
}

const accents = ['#ffbe4f', '#8fe0fc', '#c7f094', '#f9a4c1', '#d9b6fc', '#ffd79b', '#6fe7d2', '#ff9869']
export function Face({ member }) {
  return (
    <span aria-hidden="true" className={'face' + (member?.art ? ' dressed' : '')} style={member?.paint}>
      {!member?.art && (member?.label?.[0] || '·')}
    </span>
  )
}
export function Office({ team, rows, posts, demo, focus, open, onExchange }) {
  const room = useWalking(team, rows, demo, onExchange)
  const viewport = useRef(null),
    drag = useRef(null)
  const [zoom, setZoom] = useState(1)
  const visible = team.filter((m) => m.state !== 'removed')
  const kinds = visible.map((m) => m.kind)
  const links = connections(posts || rows.filter((e) => e.type === 'post'), focus, visible)
  const levels = Math.max(0, Math.ceil((Math.max(...visible.map((m) => m.seat)) - 7) / 2))
  const height = 100 + levels * 35
  const change = (delta) => setZoom((z) => clamp(Math.round((z + delta) * 10) / 10, 0.7, 2))
  useEffect(() => {
    const actor = visible.find((m) => m.name === focus)
    if (!actor) return
    const el = viewport.current,
      [x, y] = base(actor.seat)
    const area = room.current
    el.scrollTo({
      left: area.offsetLeft + (area.clientWidth * x) / 100 - el.clientWidth / 2,
      top: (area.clientHeight * y) / 100 - el.clientHeight * 0.54,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }, [focus, zoom])
  return (
    <section className="floor" aria-label="协作工坊">
      <div
        className="viewport"
        ref={viewport}
        onPointerDown={(e) => {
          if (e.target.closest('button') || e.pointerType !== 'mouse') return
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = [e.clientX + e.currentTarget.scrollLeft, e.clientY + e.currentTarget.scrollTop]
        }}
        onPointerMove={(e) => {
          if (drag.current) {
            e.currentTarget.scrollLeft = drag.current[0] - e.clientX
            e.currentTarget.scrollTop = drag.current[1] - e.clientY
          }
        }}
        onLostPointerCapture={() => (drag.current = null)}
      >
        <div className="map" style={{ '--zoom': zoom, '--extent': height / 100 }}>
          <div className="room" ref={room}>
            {Array.from({ length: levels }, (_, i) => (
              <div key={i} className="annex" style={{ top: 100 + i * 35 + '%' }} />
            ))}
            {visible.map((m) => {
              const [x, y] = base(m.seat),
                name = title(m.name, demo),
                mode = activity(m)
              const duplicate = kinds.indexOf(m.kind) !== kinds.lastIndexOf(m.kind)
              const relation = focus && focus !== m.name ? links.get(m.name) || 0 : undefined
              const description = [m.model || m.label || platform(m.provider), statusText[mode], m.file]
                .filter(Boolean)
                .join(' · ')
              return (
                <React.Fragment key={m.name}>
                  {x !== 50 && <Bench member={m} x={x < 50 ? 11 : 89} y={y - 6} />}
                  <div
                    className="actor"
                    data-seat={m.seat}
                    data-kind={m.kind}
                    data-mode={mode}
                    data-relation={relation}
                    data-side={x > 50 ? 'right' : 'left'}
                    style={{
                      ...m.paint,
                      '--homeX': x + 'cqw',
                      '--homeY': y + 'cqh',
                      '--homeZ': y * 10,
                      '--dir': x > 50 ? '100%' : '0%',
                      '--accent-seat': duplicate ? accents[m.seat % accents.length] : undefined,
                      '--delay': -m.seat * 0.41 + 's',
                    }}
                  >
                    <button
                      className="bot"
                      aria-label={name + ' 对话'}
                      aria-pressed={focus === m.name}
                      title={description}
                      aria-description={description}
                      onClick={() => open(m.name)}
                    >
                      <span className="shadow" />
                      <span className={m.art ? 'sprite' : 'token'}>
                        {!m.art && (m.label || name)[0]}
                      </span>
                      <ActivityIcon mode={mode} />
                      <span className="handoff" aria-hidden="true" hidden>
                        <svg viewBox="0 0 16 16" shapeRendering="crispEdges">
                          <path
                            fill="#783b13"
                            d="M6 0h4v2h2v2h2v2h2v4h-2v2h-2v2h-2v2H6v-2H4v-2H2v-2H0V6h2V4h2V2h2z"
                          />
                          <path fill="#fff5b5" d="M6 2h4v2h2v2h2v4h-2v2h-2v2H6v-2H4v-2H2V6h2V4h2z" />
                          <path fill="currentColor" d="M7 3h2v2h2v2h2v2h-2v2H9v2H7v-2H5V9H3V7h2V5h2z" />
                          <path fill="white" d="M6 5h3v2H8v1H6z" />
                        </svg>
                      </span>
                      <span className="sign" aria-hidden="true" />
                      <span className="nameplate">
                        {duplicate && <i aria-hidden="true">{m.seat + 1}</i>}
                        <b>{name}</b>
                        {m.label && <span>{m.label}</span>}
                      </span>
                    </button>
                  </div>
                </React.Fragment>
              )
            })}
          </div>
        </div>
      </div>
      {(levels > 0 || zoom !== 1) && (
        <div className="zoom">
          <button aria-label="缩小" disabled={zoom <= 0.7} onClick={() => change(-0.1)}>
            −
          </button>
          <button aria-label="重置缩放" onClick={() => setZoom(1)}>
            {Math.round(zoom * 100)}%
          </button>
          <button aria-label="放大" disabled={zoom >= 2} onClick={() => change(0.1)}>
            +
          </button>
        </div>
      )}
    </section>
  )
}
