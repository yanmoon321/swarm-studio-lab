import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Search,
  X,
  UserPlus,
  Settings2,
  CircleAlert,
  RotateCcw,
  Check,
} from 'lucide-react'
import { members, title, useStudio, command } from './data'
import { costume } from './cast'
import { Brand, Office, Face } from './office'
import { demoTeam, initialPosts } from './demo'
import { Controls, WorkLog, Recovery, statusText, isWorker, pending } from './details'
import { Thread, Composer, Tool } from './thread'
import './studio.css'
import './panel.css'

const phases = { running: '运行中', done: '完成', failed: '中断', review: '待复查' }

function History({ runs, id, choose, close }) {
  return (
    <section className="history">
      <button className="goBack" onClick={close}>
        <ChevronLeft />
        会话记录
      </button>
      {[...runs, { id: 'demo', project: '示例', goal: '协作工坊' }].map((r) => (
        <button key={r.id} aria-current={r.id === id ? 'true' : undefined} onClick={() => choose(r.id)}>
          <span>
            <b>{r.project}</b>{' '}
            {r.time && (
              <time>
                {new Date(r.time).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' })}
              </time>
            )}
            <span className="goal">{r.goal}</span>
          </span>
          {r.state && <small>{phases[r.state]}</small>}
        </button>
      ))}
    </section>
  )
}

function Session({ rows, id, runs, select, connected, pin, capabilities: caps, phase, problem, sync }) {
  const demo = id === 'demo'
  const [focus, setFocus] = useState('')
  const [past, history] = useState(false)
  const [demoPosts, setDemoPosts] = useState(initialPosts)
  const [mode, setMode] = useState('chat')
  const [query, setQuery] = useState('')
  const [quoted, quote] = useState(null)
  const [jump, setJump] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  const [notice, notify] = useState('')
  const positions = useRef(new Map())
  const drafts = useRef(new Map())
  const request = useRef(null)
  const team = (demo ? demoTeam : members(rows)).map((m, seat) => costume({ ...m, seat }))
  const posts = demo ? demoPosts : rows.filter((e) => e.type === 'post')
  const who = team.find((m) => m.name === focus)
  const source = rows.find(
    (e) => e.type === 'control' && (e.action === 'restore' || e.action === 'retry'),
  )?.value
  const search = mode === 'search'
  const last = rows.at(-1)
  const isLive = caps.live && phase === 'running'
  const issues = !demo && phase === 'running' ? pending(team, posts) : []
  const activation = who?.transition !== 'remove' && who?.state !== 'removed'
  const workers = team.filter((m) => isWorker(m) && m.state !== 'removed')
  const control =
    isLive && activation && (who ? focus !== 'coordinator' : team.some(isWorker) && workers.length < 6)
  const canChat = isLive && activation && mode === 'chat'
  const detail = who && (who.task || who.events.length || who.files.length || who.model || who.provider)
  const close = useCallback(() => {
    setMode('chat')
    setQuery('')
    fail('')
  }, [])
  const open = useCallback(
    (name) => {
      if (name) pin()
      history(false)
      setFocus(name)
      close()
      quote(null)
    },
    [pin, close],
  )
  function show(next) {
    pin()
    close()
    if (next !== mode) setMode(next)
  }
  function reply(post) {
    pin()
    close()
    quote(post)
  }
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => notify(''), 2400)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    if ((mode === 'controls' && !control) || (mode === 'issues' && !issues.length)) close()
  }, [mode, control, issues.length, close])
  useEffect(() => {
    const escape = (e) => {
      if (e.key !== 'Escape' || e.isComposing) return
      if (past) history(false)
      else if (mode !== 'chat') close()
      else if (quoted) quote(null)
      else open('')
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [mode, past, quoted, open, close])
  async function submit(action, target, value = '', replyTo) {
    if (busy || request.current?.pending) return false
    pin()
    const body = { action, target, value, replyTo }
    const signature = JSON.stringify(body)
    const key = request.current?.signature === signature ? request.current.key : crypto.randomUUID()
    request.current = { key, signature, pending: true }
    fail('')
    setBusy(true)
    try {
      const result = await command(id, body, key)
      request.current = null
      if (result.run && result.run !== id) {
        select(result.run)
        sync()
      } else if (action === 'add') notify('已加入团队')
      else if (action === 'model') notify('下一轮切换模型')
      else if (action === 'send') notify('已发送')
      return true
    } catch (e) {
      request.current.pending = false
      fail(e.message === 'Failed to fetch' ? '连接中断，请重试' : e.message)
      return false
    } finally {
      setBusy(false)
    }
  }
  const toIssue = (item) => {
    open(item.member.name)
    if (item.question && isLive) reply(item.question)
  }
  return (
    <>
      <header>
        <button
          className="brand"
          disabled={!runs.length}
          onClick={() => {
            pin()
            history(!past)
          }}
          aria-expanded={past}
          aria-label="Swarm 会话"
        >
          <Brand />
          Swarm{runs.length > 0 && <ChevronDown className="historyToggle" />}
        </button>
        {runs[0] && id !== runs[0].id ? (
          <button className="latest" onClick={() => select('')}>
            最新会话
            <ChevronRight size={14} />
          </button>
        ) : (
          source &&
          runs.some((r) => r.id === source) && (
            <button className="latest" onClick={() => select(source)}>
              <ChevronLeft size={14} />
              原会话
            </button>
          )
        )}
        {!connected ? (
          <small role="status">重连中</small>
        ) : problem ? (
          <button className="latest" onClick={sync}>
            <RotateCcw size={14} />
            {problem}
          </button>
        ) : null}
        {issues.length > 0 && (
          <button
            className="needs"
            aria-expanded={issues.length > 1 ? mode === 'issues' : undefined}
            onClick={() => (issues.length === 1 ? toIssue(issues[0]) : show('issues'))}
          >
            <CircleAlert size={16} />
            {issues.length} 项待处理
          </button>
        )}
        {!demo && phase !== 'running' && (
          <small className={'phase ' + (last.status === 'review' ? 'review' : phase)}>
            {phase === 'done' && last.status !== 'review' && <Check size={15} />}
            {phases[last.status === 'review' ? 'review' : phase]}
          </small>
        )}
      </header>
      <main>
        {past ? (
          <History
            runs={runs}
            id={id}
            close={() => history(false)}
            choose={(key) => {
              select(key)
              history(false)
            }}
          />
        ) : (
          <Office
            onExchange={setDemoPosts}
            team={team}
            rows={rows}
            posts={posts}
            demo={demo}
            focus={focus}
            open={open}
          />
        )}
        <aside aria-label="聊天">
          <div className="chatHead">
            {search ? (
              <input
                type="search"
                autoFocus
                aria-label="搜索对话"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            ) : (
              <>
                {(who || mode !== 'chat') && (
                  <Tool
                    className="back"
                    label={mode === 'chat' ? '全部消息' : '返回对话'}
                    onClick={() => (mode === 'chat' ? open('') : close())}
                  >
                    <ChevronLeft />
                  </Tool>
                )}
                {who && mode !== 'issues' && <Face member={who} />}
                <div className="heading">
                  <h1 title={focus}>
                    {mode === 'issues'
                      ? '待处理'
                      : mode === 'controls' && !who
                        ? '添加成员'
                        : who
                          ? title(focus, demo)
                          : '协作消息'}
                  </h1>
                  {who && mode !== 'issues' && (
                    <span className={'state ' + who.state} title={who.detail || statusText(who)}>
                      {statusText(who)}
                    </span>
                  )}
                </div>
              </>
            )}
            {(mode === 'chat' || search) && (
              <Tool
                className="search"
                label={search ? '结束搜索' : '搜索'}
                onClick={() => show('search')}
              >
                {search ? <X /> : <Search />}
              </Tool>
            )}
            {mode === 'chat' && control && (
              <Tool
                className="manage"
                label={who ? '成员设置' : '添加成员'}
                onClick={() => show('controls')}
              >
                {who ? <Settings2 /> : <UserPlus />}
              </Tool>
            )}
          </div>
          {last.type === 'failed' && <div className="panelFailure">{last.message}</div>}
          {mode === 'chat' && detail && (
            <button className="summary" aria-label="任务与执行记录" onClick={() => show('work')}>
              <span>
                {who.task || who.model || '执行记录'}
                {who.files.length > 0 && <small>{who.files.join(' · ')}</small>}
              </span>
              <ChevronRight size={16} />
            </button>
          )}
          {mode === 'chat' && who?.detail && ['blocked', 'approval', 'error'].includes(who.activity) && (
            <div className="reason">{who.detail}</div>
          )}
          {mode === 'issues' ? (
            <div className="sheet needsList">
              {issues.map((item) => (
                <button
                  key={item.member.name + (item.question?.seq || '')}
                  onClick={() => toIssue(item)}
                >
                  <Face member={item.member} />
                  <span>
                    <strong>{title(item.member.name, demo)}</strong>
                    {item.reason || statusText(item.member)}
                  </span>
                </button>
              ))}
            </div>
          ) : mode === 'work' && who ? (
            <WorkLog who={who} />
          ) : mode === 'controls' && control ? (
            <Controls {...{ who, team, submit, busy, close }} />
          ) : (
            <Thread
              key={'thread-' + focus}
              {...{ posts, team, demo, focus, open, query, search, pin, jump }}
              positions={positions.current}
              reply={canChat ? reply : null}
              onJump={(seq, name) => {
                open(name)
                setJump(seq)
              }}
              clearJump={() => setJump(0)}
            />
          )}
          {error && (
            <div className="commandError" role="alert">
              {error}
              <Tool label="关闭错误" onClick={() => fail('')}>
                <X />
              </Tool>
            </div>
          )}
          <span className="spoken" role="status">
            {notice || (issues.length ? issues.length + ' 项待处理' : '')}
          </span>
          {canChat && (
            <Composer
              key={'compose-' + focus}
              drafts={drafts.current}
              {...{ focus, quoted, submit, busy, pin }}
              unquote={() => quote(null)}
            />
          )}
          {mode === 'chat' && phase !== 'running' && <Recovery {...{ caps, submit, busy }} />}
        </aside>
      </main>
    </>
  )
}

function App() {
  const state = useStudio()
  return state.rows.length ? (
    <Session {...state} key={state.id} />
  ) : (
    <header>
      <div className="brand">
        <Brand />
        Swarm
      </div>
      {state.problem && (
        <button
          className="latest"
          onClick={() => {
            state.select('')
            state.sync()
          }}
        >
          <RotateCcw size={14} />
          {state.problem}
        </button>
      )}
    </header>
  )
}
createRoot(document.getElementById('root')).render(<App />)
