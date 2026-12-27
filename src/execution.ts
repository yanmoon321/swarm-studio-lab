import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { workerId } from './actor.js'
import { cancelFile, put, readJob, record, report, type Job, type Attempt } from './jobs.js'
import { executable, promptInput } from './providers.js'
import { agyStream } from './agy-stream.js'
import { stamp, stopTree, classify, captureWorker } from './runtime.js'
import { baseline, taskFile } from './policy.js'
import { startAttempt } from './attempt.js'
import { attemptLog, checkMessage, monitor, inspectJob } from './monitor.js'
import { locked, save, text, type Repo } from './workspace.js'
import { config } from './config.js'
import type { Config } from './schema.js'
import { command, policyDigest, type Launcher } from './invocation.js'
import { slots, canReview, verifyReferences } from './admission.js'

export async function foreground(r: Repo, id: string) {
  await worker(r, id, executable, true)
  await inspectJob(r, id)
  return id
}

class AttemptTimeout extends Error {}

type Check = (now: number) => void

async function recordedAttempt(r: Repo, c: Config, j: Job, launcher: Launcher, check: Check) {
  const trace: Attempt = { provider: j.provider, start: new Date().toISOString(), outcome: 'running' }
  j.attemptHistory ??= []
  j.attemptHistory.push(trace)
  j.attempts++
  if (j.provider === 'agy') j.agyMode = j.readOnly ? 'plan' : c.providers.agy.mode
  put(r, j)
  try {
    const result = await attempt(r, c, j, launcher, check)
    trace.outcome = result
    return result
  } catch (error) {
    trace.outcome =
      error instanceof AttemptTimeout
        ? 'timeout'
        : fs.existsSync(cancelFile(r, j.id))
          ? 'cancelled'
          : 'failed'
    throw error
  } finally {
    trace.end = new Date().toISOString()
    put(r, j)
  }
}

async function attempt(
  r: Repo,
  c: Config,
  j: Job,
  launcher: Launcher,
  check: Check,
): Promise<'ok' | 'quota' | 'capacity'> {
  const log = attemptLog(r, j)
  const candidate = log + '.out'
  const [exe, ...args] = command(r, c, j, candidate, launcher)
  const taskBody = text(taskFile(r, j.task))
  const instruction = args.pop()!
  const body = '\n下面是任务书原文，无需重复打开任务书或检查其他任务。\n' + taskBody
  const prompt = instruction + body
  const stdin = promptInput(j.provider, args, prompt)
  const stream = stdin && j.provider === 'agy' ? agyStream(prompt, args) : undefined
  const fd = fs.openSync(log, 'wx', 0o600)
  let output = fd
  const warn = (message: string) => {
    j.warning = [j.warning, message].filter(Boolean).join('\n')
  }
  let scope: ReturnType<typeof startAttempt> | undefined
  try {
    let cancelled = false,
      killAt = 0
    if (j.provider !== 'codex') output = fs.openSync(candidate, 'wx', 0o600)
    scope = startAttempt(j.id, exe, args, r.root, stdin, stream ? 'pipe' : output, fd, warn)
    const ch = scope.child
    if (stream) ch.stdout!.on('data', stream.read)
    let brokenInput = false
    const code = await new Promise<number | null>((resolve, reject) => {
      const limit = c.defaults.timeoutMinutes
      const deadline = limit == null ? Infinity : Date.now() + limit * 60_000
      let timer: NodeJS.Timeout
      ch.once('error', (e) => {
        clearInterval(timer)
        reject(e)
      })
      ch.once('close', (code) => {
        clearInterval(timer)
        delete j.child
        delete j.childStamp
        resolve(code)
      })
      if (!ch.pid) return
      if (ch.stdin) {
        ch.stdin.on('error', () => { brokenInput = true })
        ch.stdin.end(stream?.input ?? prompt)
      }
      j.child = ch.pid
      j.childStamp = stamp(ch.pid)
      put(r, j)
      timer = setInterval(() => {
        if (!ch.pid || ch.exitCode !== null || ch.signalCode !== null) return
        if (cancelled) {
          if (process.platform !== 'win32' && Date.now() > killAt)
            try {
              process.kill(-ch.pid, 'SIGKILL')
            } catch {}
          return
        }
        const now = Date.now()
        if (fs.existsSync(cancelFile(r, j.id)) || now >= deadline) {
          cancelled = true
          killAt = now + 3000
          stopTree(ch.pid)
          return
        }
        try {
          check(now)
        } catch (error) {
          console.warn('本次运行检查未完成', (error as Error).message)
        }
      }, 500)
    })
    if (fs.existsSync(cancelFile(r, j.id))) throw Error('任务已取消')
    if (cancelled) throw new AttemptTimeout('任务超时，请检查现场')
    if (code === 0 && brokenInput) throw Error('本次任务输入未完整发送')
    if (code === 0 && stream) fs.writeFileSync(output, stream.finish())
    const result = fs.existsSync(candidate) ? text(candidate).trim() : ''
    const diagnostic = j.provider === 'agy' || code !== 0 || !result ? text(log).slice(-8000) : ''
    const denied =
      j.provider === 'agy' &&
      /permission.*headless mode|headless mode.*(?:auto-denied|denied)|soft-denied/i.test(diagnostic)
    if (denied) warn('agy 有工具权限被拒，核对报告中的实际检查和未验证项。' + log)
    if (code === 0 && result) {
      save(report(r, j.id), result + '\n')
      if (/^\s*(?:\*\*)?\[(?:BLOCKED|FAILED)\]/i.test(result))
        throw Error('执行受阻或检查失败，请查看 ' + report(r, j.id))
      return 'ok'
    }
    if (denied)
      throw Error(
        'agy 非交互模式拒绝了工具权限。当前模式 ' +
          (j.agyMode ?? 'inherit') +
          '。核对日志和当前改动后，可改用内置文件工具或更换已授权的执行平台。' +
          log,
      )
    const failure = classify(diagnostic)
    if (failure !== 'error') return failure
    throw Error('执行失败或没有报告，请检查 ' + log)
  } finally {
    fs.closeSync(fd)
    if (output !== fd) fs.closeSync(output)
    await scope?.release()
  }
}
export async function worker(r: Repo, id: string, launcher: Launcher = executable, foreground = false) {
  const f = record(r, id)
  for (let n = 0; n < 100 && !fs.existsSync(f); n++) await delay(50)
  const j = readJob(f)
  if (j.pid !== process.pid || j.status !== 'running' || (!foreground && workerId() !== id))
    throw Error('任务身份不符')
  try {
    const c = config(r)
    if (j.policyDigest && j.policyDigest !== policyDigest(c, j))
      throw Error('派发策略已变化，请核对配置后重新派发')
    let retries = 0
    const { full: initial, outside } = await captureWorker(r, j.owns, 'before')
    const check = monitor(r, j, initial, () => {
      put(r, j)
      if (foreground && j.lastCheck) console.error(checkMessage(id, j.lastCheck))
    })
    if (j.parent) {
      const parent: Job = readJob(record(r, j.parent))
      if (!canReview(r, parent) || parent.snapshot !== initial) throw Error('复查对象已改变')
    }
    while (true) {
      if (baseline(r, j.task) !== j.baseline) throw Error('任务书、分支或基线已变化，请复核')
      if (fs.existsSync(cancelFile(r, id))) throw Error('任务已取消')
      if (j.attempts && (await captureWorker(r)).full !== initial) throw Error('工作区已变化，停止重派')
      verifyReferences(r, j, c)
      const result = await recordedAttempt(r, c, j, launcher, check)
      if (result === 'ok') {
        if (j.baseline !== baseline(r, j.task)) throw Error('任务书、分支或 HEAD 已变更，请人工核对')
        verifyReferences(r, j)
        const after = await captureWorker(r, j.owns)
        if (outside && outside !== after.outside)
          throw Error('负责路径以外出现修改，保留现场，主会话须核对差异')
        if (!j.readOnly && j.owns?.length) {
          j.initialSnapshot = initial
          j.delivery = after.delivery
        }
        j.snapshot = after.full
        if (j.readOnly && j.snapshot !== initial) throw Error('只读期间工作区出现修改，请人工核对')
        j.revision = j.baseline
        j.status = 'review'
        break
      }
      if (initial !== (await captureWorker(r)).full) throw Error('工作区有变化，停止重派，请先复核')
      if (result === 'capacity' && retries < c.defaults.capacityRetries) {
        await delay(1000 * 2 ** retries++)
        continue
      }
      if (result === 'quota' && j.fallback) {
        j.provider = j.fallback
        j.fallback = null
        delete j.model
        delete j.effort
        locked(r.state, () => {
          slots(r, c, j)
          put(r, j)
        })
        retries = 0
        continue
      }
      throw Error(result + '：未完成，请检查任务日志')
    }
  } catch (e) {
    j.status = fs.existsSync(cancelFile(r, id)) ? 'cancelled' : 'failed'
    j.error = (e as Error).message
  }
  j.end = new Date().toISOString()
  put(r, j)
}
