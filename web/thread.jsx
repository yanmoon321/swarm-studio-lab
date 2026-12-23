import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ArrowRight, Reply, CornerUpLeft, ArrowDown, ArrowUp, X } from 'lucide-react'
import { title } from './data'
import { Face } from './office'

function clock(time) {
  return new Date(time).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function Tool({ label, children, className = '', ...rest }) {
  return (
    <button type="button" className={'tool ' + className} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  )
}

function Bubble({ text }) {
  const [expanded, setExpanded] = useState(false)
  const long = text.length > 360 || text.split('\n').length > 9
  return (
    <div className="bubble">
      <div className={long && !expanded ? 'clamped' : ''}>{text}</div>
      {long && (
        <button className="readMore" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : '展开'}
          <ChevronDown size={14} />
        </button>
      )}
    </div>
  )
}

function inThread(m, focus) {
  if (!focus) return true
  return (
    m.from === focus ||
    m.to.includes(focus) ||
    m.to.includes('all') ||
    (focus === 'coordinator' && (m.from === 'user' || !m.to.length))
  )
}

const intentLabels = {
  assign: '派给',
  question: '问',
  handoff: '交给',
  review: '复核',
  reply: '回复',
  request: '请求',
  return: '退回',
}
function Recipients({ post, team, demo, open }) {
  const targets = post.to.length
    ? post.to
    : post.intent === 'question'
      ? ['user']
      : post.intent === 'info' || post.from === 'coordinator' || post.from === 'verifier'
        ? []
        : ['coordinator']
  if (!targets.length) return null
  const label =
    post.intent === 'return' && !post.to.length
      ? '回传'
      : post.intent === 'request' && post.from === 'user'
        ? null
        : intentLabels[post.intent]
  return (
    <>
      {label ? <span className="intent">{label}</span> : <ArrowRight aria-hidden="true" />}
      <span className={'targets' + (targets.length > 1 ? ' many' : '')}>
        {targets.map((name) => {
          const label = title(name, demo)
          return team.some((m) => m.name === name) ? (
            <button key={name} title={label} onClick={() => open(name)}>
              {label}
            </button>
          ) : (
            <span key={name}>{label}</span>
          )
        })}
      </span>
    </>
  )
}

export function Thread({
  team,
  focus,
  open,
  posts,
  demo,
  pin,
  reply,
  query,
  search,
  positions,
  jump,
  onJump,
  clearJump,
}) {
  const list = useRef(null)
  const cursor = useRef(positions.get(focus) ?? { follow: true, read: 0, top: 0 })
  const [read, setRead] = useState(cursor.current.read)
  const q = query.trim().toLowerCase()
  const messages = posts.filter(
    (m) =>
      inThread(m, focus) &&
      (!q ||
        [m.message, title(m.from, demo), ...m.to.map((n) => title(n, demo))]
          .join(' ')
          .toLowerCase()
          .includes(q)),
  )
  const latest = messages.at(-1)?.seq ?? 0
  const unread = read && !search ? messages.filter((m) => m.seq > read) : []
  const bySeq = new Map(posts.map((m) => [m.seq, m]))

  const track = () => {
    if (search) return
    const el = list.current
    const follow = el.scrollHeight - el.scrollTop - el.clientHeight < 5
    cursor.current.follow = follow
    cursor.current.top = el.scrollTop
    if (follow) {
      cursor.current.read = latest
      setRead(latest)
    } else pin()
    positions.set(focus, cursor.current)
  }

  useLayoutEffect(() => {
    const el = list.current
    if (search) {
      el.scrollTop = 0
      return
    }
    if (jump) {
      const item = el.querySelector('[data-seq="' + jump + '"]')
      if (item) {
        item.scrollIntoView({ block: 'center' })
        item.focus({ preventScroll: true })
      }
      clearJump()
      track()
      return
    }
    if (cursor.current.follow) {
      el.scrollTop = el.scrollHeight
      track()
    } else el.scrollTop = cursor.current.top
  }, [latest, search, jump, q])
  useEffect(() => {
    const el = list.current
    const watch = new ResizeObserver(() => {
      if (!search && cursor.current.follow) el.scrollTop = el.scrollHeight
    })
    watch.observe(el)
    return () => watch.disconnect()
  }, [search])

  return (
    <div className="transcript">
      <div
        className="messages"
        role="log"
        aria-label="消息记录"
        aria-live="off"
        ref={list}
        onScroll={track}
        tabIndex={0}
      >
        {messages.map((m) => {
          const author = team.find((a) => a.name === m.from)
          const quoted = bySeq.get(m.replyTo)
          const dest = !demo && m.to.length === 1 && team.find((a) => a.name === m.to[0])
          const receipt =
            dest &&
            (m.intent === 'assign' && dest.claimed > m.seq
              ? '已领取'
              : dest.seen >= m.seq
                ? '已读'
                : dest.claimed > m.seq && m.from === 'user'
                  ? '已送达'
                  : '')
          return (
            <React.Fragment key={m.seq}>
              {unread[0]?.seq === m.seq && <div className="unreadLine">新消息</div>}
              <article
                data-seq={m.seq}
                tabIndex={-1}
                className={m.from === (focus || 'user') ? 'mine' : ''}
              >
                <button
                  className="author"
                  aria-label={title(m.from, demo)}
                  disabled={!author || m.from === focus}
                  onClick={() => open(m.from)}
                >
                  <Face member={author ?? { label: title(m.from, demo) }} />
                </button>
                <div className="text">
                  <div className="by">
                    <strong title={title(m.from, demo)}>{title(m.from, demo)}</strong>
                    <Recipients post={m} team={team} demo={demo} open={open} />
                    <time dateTime={m.time}>
                      {receipt ? receipt + ' · ' : ''}
                      {m.clock || clock(m.time)}
                    </time>
                    {reply && author && author.state !== 'removed' && author.transition !== 'remove' && (
                      <Tool
                        className="quoteAction"
                        label={'回复 ' + title(m.from, demo)}
                        onClick={() => reply(m)}
                      >
                        <Reply />
                      </Tool>
                    )}
                  </div>
                  {quoted && (
                    <button
                      className="quoteRef"
                      onClick={() => onJump(quoted.seq, inThread(quoted, focus) ? focus : '')}
                    >
                      <CornerUpLeft size={13} />
                      <span>
                        {title(quoted.from, demo)} · {quoted.message}
                      </span>
                    </button>
                  )}
                  <Bubble text={m.message} />
                </div>
              </article>
            </React.Fragment>
          )
        })}
        {q && !messages.length && <small>0 条匹配</small>}
      </div>
      {unread.length > 0 && (
        <button
          className="unread"
          onClick={() => {
            list.current.scrollTop = list.current.scrollHeight
            track()
          }}
        >
          <ArrowDown size={14} />
          {unread.length} 条新消息
        </button>
      )}
    </div>
  )
}

export function Composer({ focus, quoted, unquote, submit, busy, pin, drafts }) {
  const input = useRef(null)
  const [draft, setDraft] = useState(drafts.get(focus) ?? '')
  const target = quoted?.from || focus || 'coordinator'
  useEffect(() => {
    if (quoted) input.current.focus()
  }, [quoted])
  const change = (value) => {
    setDraft(value)
    drafts.set(focus, value)
  }
  const send = async (e) => {
    e.preventDefault()
    if (busy || !draft.trim()) return
    const ok = await submit('send', target, draft.trim(), quoted?.seq)
    if (ok) {
      change('')
      unquote()
      input.current?.focus()
    }
  }
  return (
    <form className="composer" noValidate onSubmit={send}>
      {quoted && (
        <div className="quoting">
          <Reply size={14} />
          <span>
            {title(target, false)} · {quoted.message}
          </span>
          <Tool label="取消引用" onClick={unquote}>
            <X />
          </Tool>
        </div>
      )}
      <div className="writeLine">
        <textarea
          ref={input}
          rows={1}
          maxLength={2000}
          required
          readOnly={busy}
          onFocus={pin}
          aria-label={'发给' + title(target, false)}
          placeholder={target === 'coordinator' ? '补充团队要求' : '公开提及 @' + title(target, false)}
          value={draft}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault()
              e.currentTarget.form.requestSubmit()
            }
          }}
        />
        <button type="submit" className="send" aria-label="发送" disabled={busy || !draft.trim()}>
          <ArrowUp />
        </button>
      </div>
    </form>
  )
}
