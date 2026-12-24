import React, { useState } from 'react'
import {
  Pause,
  Play,
  UserMinus,
  SlidersHorizontal,
  Check,
  FileCode,
  ChevronDown,
  UserPlus,
  RotateCcw,
  MessageSquarePlus,
} from 'lucide-react'
import { title, platform } from './data'

export const isWorker = (m) => m && !['coordinator', 'verifier'].includes(m.name)
const activity = {
  read: '阅读',
  write: '编写',
  run: '执行',
  test: '测试',
  review: '复核',
  waiting: '等待回复',
  approval: '等待授权',
  blocked: '受阻',
  result: '验证',
  diff: '改动',
  error: '执行失败',
}
const status = {
  active: '工作中',
  idle: '待命',
  paused: '已暂停',
  removed: '已移除',
  blocked: '受阻',
  waiting: '待领取',
  done: '已完成',
}

export function statusText(m) {
  if (m.transition) return m.transition === 'pause' ? '本轮后暂停' : '本轮后移除'
  if (m.state === 'active' && m.activity === 'approval')
    return [platform(m.provider), activity.approval].filter(Boolean).join(' · ')
  if (m.state === 'active' && m.activity)
    return [
      activity[m.activity],
      m.file || (['run', 'test', 'read', 'write'].includes(m.activity) ? m.detail : ''),
    ]
      .filter(Boolean)
      .join(' · ')
  if (m.state === 'waiting' && m.name === 'verifier') return '待验收'
  return status[m.state]
}

function Difference({ event }) {
  return (
    <details className="diff">
      <summary>
        <FileCode size={14} />
        <span>{event.file || '代码差异'}</span>
        <ChevronDown size={14} />
      </summary>
      <pre tabIndex={0}>
        {event.detail.split('\n').map((l, i) => (
          <span
            key={i}
            className={
              l.startsWith('+') ? 'plus' : l.startsWith('-') ? 'minus' : l.startsWith('@@') ? 'hunk' : ''
            }
          >
            {l + '\n'}
          </span>
        ))}
      </pre>
    </details>
  )
}

export function WorkLog({ who }) {
  const grouped = new Map()
  for (const e of who.events) {
    const key = JSON.stringify([e.kind, e.file, e.detail])
    const count = (grouped.get(key)?.count || 0) + 1
    grouped.delete(key)
    grouped.set(key, { ...e, count })
  }
  const events = [...grouped.values()]
  const diffs = new Map(events.filter((e) => e.kind === 'diff').map((e) => [e.file || e.seq, e]))
  const checks = events.filter((e) => ['result', 'error'].includes(e.kind))
  const ops = events.filter((e) => !['result', 'error', 'diff'].includes(e.kind))
  const route = [platform(who.provider), who.model, who.effort].filter(Boolean).join(' · ')
  return (
    <div className="sheet workLog">
      {route && <div className="route">{route}</div>}
      {who.task && <p className="assignment">{who.task}</p>}
      {who.files
        .filter((f) => !diffs.has(f))
        .map((f) => (
          <div className="fileLine" key={f}>
            <FileCode size={14} />
            {f}
          </div>
        ))}
      {[...diffs.values()].map((e) => (
        <Difference key={e.seq} event={e} />
      ))}
      {checks.map((e) => (
        <div className={'result ' + e.kind} key={e.seq}>
          {e.file && <span>{e.file} · </span>}
          {e.detail}
          {e.count > 1 && ' × ' + e.count}
        </div>
      ))}
      {ops.length > 0 && (
        <ol>
          {ops
            .slice()
            .reverse()
            .map((e) => (
              <li key={e.seq}>
                {e.detail || activity[e.kind]}
                {e.file && e.file !== e.detail ? ' · ' + e.file : ''}
                {e.count > 1 && ' × ' + e.count}
              </li>
            ))}
        </ol>
      )}
    </div>
  )
}

function MemberForm({ mode, who, busy, submit, close, team }) {
  const [value, setValue] = useState(mode === 'model' ? who.nextModel || who.model || '' : '')
  const [name, setName] = useState('')
  const [invalid, fail] = useState('')
  async function save(e) {
    e.preventDefault()
    if (
      mode === 'add' &&
      (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) ||
        ['coordinator', 'verifier', 'user', 'all', 'monitor'].includes(name) ||
        team.some((m) => m.name === name))
    ) {
      fail('成员名重复或无效，请使用小写英文开头的标识。')
      return
    }
    if (!value.trim()) {
      fail(mode === 'add' ? '任务不能为空' : '模型不能为空')
      return
    }
    if (
      mode === 'model' &&
      (!/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,119}$/.test(value.trim()) || /\.\.|\/\//.test(value))
    ) {
      fail('模型 ID 无效')
      return
    }
    if (await submit(mode, mode === 'add' ? name : who.name, value.trim())) close()
  }
  return (
    <form className="sheet edit" noValidate onSubmit={save} onInput={() => fail('')}>
      {mode === 'add' ? (
        <>
          <label htmlFor="member-name">
            成员名
            <input
              autoFocus
              id="member-name"
              name="worker"
              value={name}
              required
              maxLength={32}
              onChange={(e) => setName(e.target.value.trim())}
            />
          </label>
          <label htmlFor="assignment">
            只读任务
            <textarea
              id="assignment"
              rows={4}
              required
              maxLength={2000}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
        </>
      ) : (
        <label htmlFor="model">
          {platform(who.provider)} 模型 · 下一轮
          <input
            id="model"
            autoFocus
            required
            maxLength={120}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        </label>
      )}
      {invalid && <small role="alert">{invalid}</small>}
      <div className="actions">
        <button type="button" onClick={close}>
          取消
        </button>
        <button className="primary" type="submit" disabled={busy}>
          {mode === 'add' ? <UserPlus /> : <Check />}
          {mode === 'add' ? '加入团队' : '切换模型'}
        </button>
      </div>
    </form>
  )
}

export function Controls({ who, team, busy, submit, close }) {
  const [edit, setEdit] = useState('')
  if (!who || edit === 'model')
    return <MemberForm mode={who ? 'model' : 'add'} {...{ who, busy, team, submit, close }} />
  const paused = who.state === 'paused' || who.transition === 'pause'
  return (
    <div className="sheet control">
      {isWorker(who) && (
        <button
          disabled={busy}
          onClick={async () => {
            if (await submit(paused ? 'resume' : 'pause', who.name)) close()
          }}
        >
          {paused ? <Play /> : <Pause />}
          {paused ? '恢复' : who.state === 'active' ? '本轮后暂停' : '暂停'}
        </button>
      )}
      <button onClick={() => setEdit('model')} disabled={busy}>
        <SlidersHorizontal />
        <span>切换模型</span>
        <small>{who.nextModel || who.model || platform(who.provider)}</small>
      </button>
      {isWorker(who) &&
        who.files.length === 0 &&
        (edit === 'remove' ? (
          <div className="actions">
            <button type="button" onClick={() => setEdit('')}>
              取消
            </button>
            <button
              className="danger"
              disabled={busy}
              onClick={async () => {
                if (await submit('remove', who.name)) close()
              }}
            >
              确认移除
            </button>
          </div>
        ) : (
          <button className="danger" onClick={() => setEdit('remove')} disabled={busy}>
            <UserMinus />
            {who.state === 'active' ? '本轮后移除' : '移除成员'}
          </button>
        ))}
    </div>
  )
}

export function Recovery({ caps, busy, submit }) {
  const [editing, edit] = useState(false)
  const [value, change] = useState('')
  if (!caps.retry && !caps.restore) return null
  return (
    <div className="recover">
      {editing ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            submit('restore', 'coordinator', value.trim())
          }}
        >
          <textarea
            maxLength={2000}
            autoFocus
            aria-label="补充要求"
            placeholder="补充要求（可选）"
            value={value}
            onChange={(e) => change(e.target.value)}
          />
          <div className="actions">
            <button type="button" onClick={() => edit(false)}>
              取消
            </button>
            <button type="submit" className="primary" disabled={busy}>
              只读续接
            </button>
          </div>
        </form>
      ) : (
        <div className="actions">
          {caps.restore && (
            <button type="button" disabled={busy} onClick={() => edit(true)}>
              <MessageSquarePlus />
              只读续接
            </button>
          )}
          {caps.retry && (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => submit('retry', 'coordinator')}
            >
              <RotateCcw />
              仅重试验收
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export function pending(team, posts) {
  const issues = []
  const answered = new Set(posts.filter((p) => p.from === 'user' && p.replyTo).map((p) => p.replyTo))
  for (const member of team) {
    if (member.state === 'removed' || member.state === 'done' || member.transition === 'remove') continue
    const reason = member.activity === 'approval' || member.activity === 'blocked'
    const questions = posts.filter(
      (p) =>
        p.from === member.name && p.intent === 'question' && (p.to.includes('user') || !p.to.length),
    )
    const unresolved = questions.filter((q) => !answered.has(q.seq))
    for (const question of unresolved) issues.push({ member, question, reason: question.message })
    if (!unresolved.length && reason)
      issues.push({
        member,
        reason: member.detail || posts.findLast((p) => p.from === member.name)?.message,
      })
  }
  return issues
}
