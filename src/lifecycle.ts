import fs from 'node:fs'
import { handoffReminder } from './handoff.js'
import { workerId } from './actor.js'
import { active, cancelFile, jobs, put, readJob, record, report, workerLost, type Job } from './jobs.js'
import { live } from './runtime.js'
import { verifyReviews, verifyProof } from './verification.js'
import { json, locked, save, text, type Repo } from './workspace.js'
import type { Config } from './schema.js'
import { assertCurrent, canReview } from './admission.js'
import { run } from './dispatch.js'

export function transition(r: Repo, c: Config, action: string, id: string, args: string[]) {
  const read = (): Job => readJob(record(r, id))
  const p = c.preferences
  const asJson = action === 'done' && args.includes('--json')
  if (asJson) args = args.filter((value) => value !== '--json')
  if (workerId()) throw Error('执行者不能改变任务状态')
  if (read().binding) throw Error('请用创建这条记录的旧版本处理该任务')
  if (action === 'retry') {
    const j = read()
    if (j.swarmPartition) throw Error('自动拆分的成员不能单独重派完整任务书，请核对其他成员的工作后按原范围重新分工')
    if (j.root !== r.root || active(j) || !['failed', 'cancelled', 'rejected', 'running'].includes(j.status))
      throw Error('请在原 worktree 续派失败、中断或退回的任务')
    if (args.length) throw Error('retry 只接收原任务编号')
    if (p.rethinkAfter && (j.rounds ?? 0) >= p.rethinkAfter)
      console.warn('返工已达配置轮数，请核对方向及任务书')
    return run(r, c, j.role, j.task, j.args ?? (j.readOnly ? ['--readonly'] : []), j)
  }
  locked(r.state, () => {
    const j = read()
    if (j.root !== r.root) throw Error('请在原任务 worktree 中执行')
    if (action === 'cancel') {
      if (workerLost(j)) throw Error('后台进程已中断，执行程序仍在运行，请核对现场后再处理')
      if (j.status !== 'running' || !live(j.pid, j.stamp) || args.join(' ') !== '--confirm')
        throw Error('仅可取消活动任务，请确认后提供 --confirm')
      save(cancelFile(r, id), 'cancel')
      console.log('已请求取消，请用 status 确认退出')
      return
    }
    if (active(j)) throw Error('任务仍在运行')
    if (j.parent && j.status === 'done' && (action === 'reject' || action === 'close')) {
      const parent = readJob(record(r, j.parent))
      if (['done', 'accepted'].includes(parent.status))
        throw Error('实现任务已完成，不能单独撤回关联审查。需要返工时请退回实现任务 ' + parent.id)
    }
    if (action === 'close') {
      if (
        !['running', 'failed', 'cancelled', 'rejected', 'review', 'done'].includes(j.status) ||
        !args.join(' ').trim()
      )
        throw Error('关闭任务需写明原因')
      j.status = 'closed'
      j.reason = args.join(' ')
    } else if (action === 'reject') {
      if (!['done', 'review'].includes(j.status) || !args.join(' ').trim())
        throw Error('仅能退回待复查或已复查任务，请附原因')
      j.status = 'rejected'
      j.reason = args.join(' ')
      j.rounds = (j.rounds ?? 0) + 1
      if (p.rethinkAfter && j.rounds >= p.rethinkAfter) console.warn('请暂停重复修改，重新选择解决方向')
    } else if (action === 'done') {
      if (j.status !== 'review' || !fs.existsSync(report(r, id)) || !text(report(r, id)).trim())
        throw Error('仅能确认有报告的待复查任务')
      const proof = args.join(' ').trim()
      const independent = !!proof && !p.crossReview.includes(j.role) && !p.independentReview.includes(j.role)
      const history = jobs(r)
      assertCurrent(r, j, independent, history)
      if (j.parent) {
        const parent: Job = readJob(record(r, j.parent))
        if (!canReview(r, parent) || parent.snapshot !== j.snapshot) throw Error('关联的实现任务已经变化')
        assertCurrent(r, parent)
      }
      verifyProof(j, p, proof)
      verifyReviews(j, p, history)
      j.status = 'done'
      j.confirmedAt = new Date().toISOString()
      j.evidence = proof
    } else throw Error('未知状态操作')
    put(r, j)
    if (j.status === 'done' && !j.readOnly && !j.parent && p.handoffReminder) {
      try {
        save(handoffReminder(r), String(Date.now()))
      } catch (error) {
        console.warn('任务已完成，未能保存交接提醒。', (error as Error).message)
      }
      console.warn('请核对运行中任务，整理交接和新会话提示词。')
    }
    if (asJson) console.log(json({ id, status: j.status, evidence: j.evidence || null }))
    else console.log(id, j.status, '不会自动归档、合并或推送')
  })
}
