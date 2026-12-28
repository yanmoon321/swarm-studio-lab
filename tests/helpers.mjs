import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('..', import.meta.url))
const entry = path.join(root, 'scripts', 'standalone.mjs')
const win = process.platform === 'win32'
// Each case mostly waits for short-lived Node and Git processes.
export const parallel = { concurrency: 4 }

function locate(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter))
    if (dir && fs.existsSync(path.join(dir, name + (win ? '.exe' : '')))) return dir
  throw Error('测试需要 PATH 中的 ' + name)
}

function execute(cmd, args, { cwd, env, input = '' }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, windowsHide: true, timeout: 60000 })
    let out = '', err = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk })
    child.once('error', reject)
    child.once('close', code => resolve({ code, out, err, all: out + err }))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

// Never let a test reach a real assistant. PATH holds only system tools and
// the stand-in, which records that it was started and returns a fixed report.
export async function sandbox(t, { git = true, claude = `console.log('A1 已核对，无改动')` } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-studio-test-')))
  t.after(() => {
    // The daemon outlives the command by design. Stop only the one this sandbox started.
    const endpoint = path.join(base, 'home', 'daemon', 'endpoint.json')
    if (fs.existsSync(endpoint))
      try { process.kill(JSON.parse(fs.readFileSync(endpoint, 'utf8')).pid) } catch { /* already exited */ }
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const bin = path.join(base, 'bin'), project = path.join(base, 'project')
  const started = path.join(base, 'claude-started')
  fs.mkdirSync(bin)
  fs.mkdirSync(project)
  const body = `require('node:fs').appendFileSync(${JSON.stringify(started)}, 'x')\n${claude}\n`
  if (win) {
    fs.writeFileSync(path.join(bin, 'claude.js'), body)
    fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\claude.js" %*\r\n')
  } else fs.writeFileSync(path.join(bin, 'claude'), '#!' + process.execPath + '\n' + body, { mode: 0o755 })

  const system = win
    ? [path.join(process.env.SystemRoot, 'System32'), path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0')]
    : ['/usr/bin', '/bin']
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !/^(?:path|CLAUDE.*|CODEX_.*|AGY_.*|ANTIGRAVITY_.*|GEMINI_.*|COPILOT_.*|CURSOR_.*|KIRO_.*|QWEN_.*|OPENCODE.*|AGENT_WORKFLOW_.*|SWARM_.*|GIT_.*|NODE_.*)$/i.test(k)))
  env.PATH = [bin, path.dirname(process.execPath), locate('git'), ...system].join(path.delimiter)
  env.SWARM_STUDIO_HOME = path.join(base, 'home')

  const run = (cmd, args, extra = {}, input) => execute(cmd, args, { cwd: project, env: { ...env, ...extra }, input })
  const target = name => path.join(project, name)
  const box = {
    project,
    cli: (args, extra, input) => run(process.execPath, [entry, ...args], extra, input),
    write(name, content) {
      fs.mkdirSync(path.dirname(target(name)), { recursive: true })
      fs.writeFileSync(target(name), content)
    },
    read: name => fs.readFileSync(target(name), 'utf8'),
    claudeStarted: () => fs.existsSync(started),
    state(name) {
      const dir = path.join(env.SWARM_STUDIO_HOME, 'workspaces')
      return fs.existsSync(dir) && fs.readdirSync(dir).some(id => fs.existsSync(path.join(dir, id, name)))
    },
    daemonStarted: () => fs.existsSync(path.join(env.SWARM_STUDIO_HOME, 'daemon')),
  }
  if (git) {
    box.write('a.txt', 'x\n')
    for (const args of [['init', '-q'], ['config', 'user.name', 'test'], ['config', 'user.email', 'test@example.invalid'],
      ['add', '-A'], ['commit', '-qm', 'init']]) {
      const { code, all } = await run('git', args)
      if (code) throw Error('git ' + args[0] + ' ' + all)
    }
  }
  return box
}

export const insideClaude = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'test' }
export const task = 'docs/workflow/tasks/a.md'
export const taskBook = '# 任务书\n\n## 目标与原始验收标准\n- A1：说明 a.txt 的内容\n\n## 范围与禁止事项\n- `a.txt` 只读\n'
