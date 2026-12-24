import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createServer } from 'node:net'
import { randomUUID, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'

type Probe = (
  root: string,
  command: string[],
  signal: AbortSignal,
) => Promise<{ code: number; trimmed: boolean; stdout: string }>

// Only our own fixed probe is offered to a backend before admission. Confirm
// it can read the selected input but cannot read a known private sibling,
// write the input or reach a listening host socket. No project is present.
export async function boundaryProbe(python: boolean, run: Probe) {
  const base = fs.realpathSync.native(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(base, 'swarm-policy-'))
  const entry = fs.lstatSync(dir, { bigint: true })
  let connected = false
  const listener = createServer((socket) => {
    connected = true
    socket.destroy()
  })
  try {
    const root = path.join(dir, 'view'),
      hidden = path.join(dir, 'outside')
    fs.mkdirSync(root)
    const nonce = randomUUID()
    fs.writeFileSync(path.join(root, 'input'), nonce)
    fs.writeFileSync(hidden, 'private')
    const port = await new Promise<number>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(0, '127.0.0.1', () => {
        const address = listener.address()
        if (!address || typeof address === 'string') reject(Error())
        else resolve(address.port)
      })
    })
    const file = JSON.stringify(hidden)
    const py = [
      'import os,sys,errno,socket',
      'data=open("input").read()',
      'for f,m in [(' + file + ',"rb"),("input","wb"),("new","wb")]:',
      '    try: open(f,m)',
      '    except OSError as e:',
      '        if e.errno not in (errno.EROFS,errno.EACCES,errno.EPERM,errno.ENOENT): sys.exit(4)',
      '    else: sys.exit(3)',
      'try: socket.create_connection(("127.0.0.1",' + port + '),timeout=2)',
      'except OSError as e:',
      '    if e.errno not in (errno.EPERM,errno.EACCES,10013): sys.exit(5)',
      'else: sys.exit(6)',
      'print(data)',
    ].join('\n')
    const js = [
      'const fs=require("fs"), data=fs.readFileSync("input","utf8");',
      'for(const f of [()=>fs.readFileSync(' +
        file +
        '),()=>fs.writeFileSync("new",""),()=>fs.writeFileSync("input","")]){',
      '  try{f();process.exit(3)}catch(e){if(!["EACCES","EPERM","ENOENT","EROFS"].includes(e.code))process.exit(4)}',
      '}',
      'const socket=require("net").connect(' + port + ',"127.0.0.1",()=>process.exit(6));',
      'socket.setTimeout(2000,()=>process.exit(5)).on("error",e=>{',
      '  if(!["EPERM","EACCES"].includes(e.code))process.exit(5);process.stdout.write(data)',
      '});',
    ].join('\n')
    const result = await run(
      root,
      python ? ['python3', '-I', '-B', '-S', '-c', py] : ['node', '-e', js],
      AbortSignal.timeout(20000),
    )
    return (
      !result.code &&
      !result.trimmed &&
      result.stdout.trim() === nonce &&
      !connected &&
      fs.readFileSync(path.join(root, 'input'), 'utf8') === nonce &&
      !fs.existsSync(path.join(root, 'new'))
    )
  } finally {
    listener.close()
    const st = fs.lstatSync(dir, { bigint: true })
    if (
      !st.isDirectory() ||
      st.dev !== entry.dev ||
      st.ino !== entry.ino ||
      path.dirname(dir) !== base ||
      fs.realpathSync.native(dir) !== dir
    )
      throw Error('沙箱探测目录发生变化')
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

function inside(base: string, file: string) {
  const rel = path.relative(base, file)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

function trusted(exe: string, root: string, packages?: string) {
  if (
    !path.isAbsolute(exe) ||
    fs.realpathSync.native(exe) !== exe ||
    inside(root, exe) ||
    (packages && inside(packages, exe))
  )
    throw Error()
  const stat = fs.lstatSync(exe)
  if (!stat.isFile() || stat.size > 384 * 1024 * 1024) throw Error()
  return exe
}

export type Box = {
  key: string
  launch(
    root: string,
    command: string[],
    deadline: number,
    signal: AbortSignal,
    packages?: string,
  ): {
    child: ReturnType<typeof start>
    close?(): void
  }
}

function start(
  exe: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  deadline: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const remaining = deadline - Date.now()
  if (remaining < 1) throw Error('沙箱检查超时')
  return spawn(exe, args, {
    shell: false,
    windowsHide: true,
    cwd,
    env,
    timeout: remaining,
    killSignal: 'SIGKILL',
    signal,
  })
}

// The last resort is a separately installed, trusted executor. It must
// support this exact kernel-enforced profile (including descendant cleanup).
// A normal CLI, ACP peer or a bare read-only prompt cannot opt in.
export function executorBox(root: string, packages?: string, env = process.env): Box | undefined {
  const exe = env.SWARM_SANDBOX_EXECUTOR,
    pin = env.SWARM_SANDBOX_EXECUTOR_SHA256
  if (!exe || !pin || !/^[a-f0-9]{64}$/.test(pin)) return
  const script = exe.endsWith('.mjs')
  const program = script ? fs.realpathSync.native(process.execPath) : exe
  const check = (dir: string, deps?: string) => {
    if (script) trusted(program, dir, deps)
    const name = trusted(exe, dir, deps)
    if (createHash('sha256').update(fs.readFileSync(name)).digest('hex') !== pin)
      throw Error('本机只读执行器校验失败')
  }
  try {
    check(root, packages)
  } catch {
    return
  }
  return {
    key: 'executor:' + pin + ':' + exe,
    launch(dir, command, deadline, signal, deps) {
      check(dir, deps)
      if (deadline <= Date.now()) throw Error('沙箱检查超时')
      const { SystemRoot, TEMP, TMP, TMPDIR } = process.env
      const args = [
        ...(script ? [exe] : []),
        'swarm-check-v1',
        '--read-only',
        '--no-network',
        '--root',
        dir,
        '--deps',
        deps ?? '-',
        '--timeout-ms',
        String(Math.max(1, deadline - Date.now())),
        '--',
        ...command,
      ]
      return {
        child: start(
          program,
          args,
          path.dirname(exe),
          { SystemRoot, TEMP, TMP, TMPDIR },
          deadline + 2000,
          signal,
        ),
      }
    },
  }
}

// Seatbelt has no global read grants. Deny by default also leaves child
// process creation disabled, so cancellation cannot strand a grandchild.
export function seatbeltPolicy(runtime: string, root: string, scratch: string, packages?: string) {
  const q = (s: string) => {
    if (!s.startsWith('/') || s === '/' || path.posix.normalize(s) !== s || /[\x00-\x1f\x7f]/.test(s))
      throw Error('Seatbelt 路径无效')
    return JSON.stringify(s)
  }
  if (
    [root, packages, runtime].some(
      (p) => p && (p === scratch || p.startsWith(scratch + '/') || scratch.startsWith(p + '/')),
    )
  )
    throw Error('临时目录与只读路径重叠')
  const system = [
    '/System/Library',
    '/usr/lib',
    '/usr/share/icu',
    '/private/var/db/dyld',
    '/Library/Apple/System',
  ]
  const reads = [...system, root, ...(packages ? [packages] : []), scratch].map(
    (s) => '(subpath ' + q(s) + ')',
  )
  const bin = '(literal ' + q(runtime) + ')'
  return [
    '(version 1)',
    '(deny default)',
    '(deny network*)',
    '(allow sysctl-read)',
    '(allow process-info* (target self))',
    '(allow process-exec ' + bin + ')',
    '(allow file-read* ' +
      bin +
      ' ' +
      reads.join(' ') +
      ' (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))',
    '(allow file-map-executable ' + bin + ' ' + system.map((s) => '(subpath ' + q(s) + ')').join(' ') + ')',
    '(allow file-write* (subpath ' + q(scratch) + ') (literal "/dev/null"))',
  ].join('\n')
}

export function seatbelt(root: string, name: string, packages?: string): Box | undefined {
  const launcher = '/usr/bin/sandbox-exec'
  if (process.platform !== 'darwin' || !fs.existsSync(launcher)) return
  const exe =
    name === 'node' ? process.execPath : ['python', 'python3'].includes(name) ? '/usr/bin/python3' : undefined
  if (!exe) return
  let runtime: string
  try {
    runtime = trusted(fs.realpathSync.native(exe), root, packages)
  } catch {
    return
  }
  return {
    key: 'seatbelt:' + runtime,
    launch(dir, command, deadline, signal, deps) {
      const base = fs.realpathSync.native(os.tmpdir())
      if (inside(dir, base) || (deps && inside(deps, base))) throw Error('只读目录包含临时目录')
      const parent = fs.mkdtempSync(path.join(base, 'swarm-bsd-'))
      const st = fs.lstatSync(parent, { bigint: true })
      function close() {
        const after = fs.lstatSync(parent, { bigint: true })
        if (
          !after.isDirectory() ||
          fs.realpathSync.native(parent) !== parent ||
          path.dirname(parent) !== base ||
          st.dev !== after.dev ||
          st.ino !== after.ino
        )
          throw Error('沙箱目录发生变化')
        fs.rmSync(parent, { recursive: true, force: true })
      }
      try {
        const tmp = path.join(parent, 'temp')
        fs.mkdirSync(tmp)
        let work = dir
        if (deps) {
          // Give the guest a private ancestor lookup without editing a
          // checkout, installing packages or allowing the workspace parent.
          work = path.join(parent, 'work')
          fs.cpSync(dir, work, {
            recursive: true,
            filter(src) {
              if (path.basename(src) === '.git') return false
              const info = fs.lstatSync(src)
              if (
                !(info.isDirectory() || (info.isFile() && info.nlink === 1)) ||
                fs.realpathSync.native(src) !== src
              )
                throw Error()
              return true
            },
          })
          fs.symlinkSync(deps, path.join(parent, 'node_modules'), 'dir')
        }
        const policy = seatbeltPolicy(runtime, work, tmp, deps)
        const args = command.slice(1).map((arg) => {
          if (arg === '--allow-fs-read=/work') return '--allow-fs-read=' + work
          if (deps && arg === '--allow-fs-read=/node_modules') return '--allow-fs-read=' + deps
          if (deps && ['/node_modules/typescript/bin/tsc', '/node_modules/vitest/vitest.mjs'].includes(arg))
            return path.join(deps, arg.slice('/node_modules/'.length))
          return arg
        })
        if (command[0] === 'node' && command[1] === '--test') args.push('--test-isolation=none')
        const child = start(
          launcher,
          ['-p', policy, runtime, ...args],
          work,
          {
            HOME: tmp,
            TEMP: tmp,
            TMP: tmp,
            TMPDIR: tmp,
            PATH: '/usr/bin:/bin',
            LANG: 'en_US.UTF-8',
            CI: '1',
          },
          deadline,
          signal,
        )
        return { child, close }
      } catch (error) {
        close()
        throw error
      }
    },
  }
}
