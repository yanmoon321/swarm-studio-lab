import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { adapter, builtin, executable } from './providers.js'
import { cometVersion, cometBin } from './comet.js'
import { codexDiagnostics, hostStatus } from './hosts.js'
import { rolePolicy } from './roles.js'
import type { Repo } from './workspace.js'
import type { Config } from './schema.js'

export function doctor(r: Repo, c: Config) {
  console.log('agy 写入模式', c.providers.agy.mode)
  console.log(
    'Git:',
    r.root,
    '\nNode:',
    process.version,
    '\n默认平台:',
    c.defaults.platform,
    '备用:',
    c.defaults.fallback ?? '关闭',
  )
  const issues: string[] = []
  const enabled = new Set([
    c.defaults.platform,
    c.defaults.fallback,
    ...Object.values(c.roles).flatMap((x) => [x.platform, x.fallback]),
  ])
  for (const p of enabled) {
    if (!p) continue
    if (p === 'auto') {
      console.log('未检测到外部执行平台，请主会话核对原生子代理和角色要求，再按项目指引处理')
      continue
    }
    let cmd: string[]
    try {
      cmd = executable(p, r.state)
      if (!builtin(p)) {
        const spec = adapter(r.state, p)
        console.log(p, spec.executable)
        if (
          !spec.readOnlyArgs &&
          Object.keys(c.roles).some((name) => {
            const role = rolePolicy(c, name)
            return role.platform === p && role.readOnly
          })
        )
          issues.push(p + ' 缺少 readOnlyArgs')
        continue
      }
    } catch (e) {
      issues.push((e as Error).message)
      continue
    }
    const [exe, ...extra] = cmd
    const result = spawnSync(exe, [...extra, '--version'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
    })
    if (result.status !== 0) issues.push('无法读取版本 ' + p)
    console.log(
      p,
      '按角色设置或沿用 CLI 默认模型',
      result.status === 0 ? result.stdout.trim().split('\n')[0] : 'CLI 不可用',
    )
  }
  const found = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['agent-workflow'], {
    windowsHide: true,
    encoding: 'utf8',
  })
  console.log(
    '命令入口:',
    found.status === 0 ? '已找到' : '当前 PATH 未找到 agent-workflow，使用钩子需配置 PATH',
  )
  const { configured, issues: hookIssues } = codexDiagnostics(r, c.preferences.confirmTools)
  console.log('Codex Hooks:', configured ? '已配置，信任状态请用 /hooks 核实' : '未配置')
  if (configured && found.status !== 0) issues.push('请确认 CLI 位于 Hook 进程的 PATH')
  issues.push(...hookIssues)
  if (r.host && r.host !== 'codex') {
    const host = hostStatus(r, r.host)
    console.log(host.id, host.state, host.path)
    if (host.state === 'installed' && found.status !== 0) issues.push('请确认 CLI 位于 Hook 进程的 PATH')
    if (host.state === 'customized' || host.state === 'disabled') issues.push('请核对主会话接入 ' + host.id)
  }
  console.log('Comet CLI ' + cometVersion, cometBin)
  for (const [stage, commands] of Object.entries(c.checks)) {
    for (const [exe] of commands ?? []) {
      if (
        spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', [exe], {
          cwd: r.root,
          windowsHide: true,
        }).status !== 0 &&
        !fs.existsSync(exe)
      )
        issues.push(stage + ' 找不到命令 ' + exe)
    }
  }
  for (const issue of issues) console.warn(issue)
  if (issues.length) process.exitCode = 1
}
