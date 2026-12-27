import { workerEnv } from './actor.js'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const windows = process.platform === 'win32'
const runner = fileURLToPath(new URL('./windows-runner.js', import.meta.url))

// One temporary directory and process scope per attempt, including retries and fallback.
export function startAttempt(
  worker: string,
  exe: string,
  args: string[],
  cwd: string,
  input: boolean,
  output: number | 'pipe',
  log: number,
  warn: (message: string) => void,
) {
  const dir = fs.mkdtempSync(path.resolve(tmpdir(), 'aw-run-'))
  const remove = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      warn('未能清理本次临时目录 ' + dir)
    }
  }
  try {
    const child = spawn(windows ? process.execPath : exe, windows ? [runner, exe, ...args] : args, {
      cwd,
      windowsHide: true,
      stdio: [input ? 'pipe' : 'ignore', output, log, ...(windows ? ['ipc' as const] : [])],
      detached: !windows,
      env: { ...workerEnv(worker), TMPDIR: dir, TEMP: dir, TMP: dir },
    })
    child.on('message', (message: { unscoped?: boolean }) => {
      if (message.unscoped) warn('本机无法建立独立进程组，请核对本次任务的临时服务。')
    })
    const release = async () => {
      // Also release an active worker if recording its PID failed during startup.
      if (windows && child.pid && child.exitCode === null && child.signalCode === null) child.kill()
      // The Windows job is closed by the runner. On POSIX only signal the private group.
      if (!windows && child.pid) {
        const group = -child.pid
        try {
          process.kill(group, 'SIGTERM')
          for (let n = 0; n < 10; n++) {
            process.kill(group, 0)
            await delay(50)
          }
          process.kill(group, 'SIGKILL')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') warn('无法确认进程组已回收 ' + child.pid)
        }
      }
      remove()
    }
    return { child, release }
  } catch (error) {
    remove()
    throw error
  }
}
