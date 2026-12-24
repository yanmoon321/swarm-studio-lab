import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { type Config, type Stage, stages } from './schema.js'
import { type Repo, hasConfig, git, text, save, meta, records } from './workspace.js'
import { managedSkillDoc } from './skills.js'

export function gitHooks(r: Repo, remove: boolean) {
  for (const stage of stages) {
    const dst = git(r.root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/' + stage)
    const dir = path.join(r.shared, 'hooks')
    if (path.relative(dir, dst) !== stage || fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      console.warn('已配置独立 hooks 目录，跳过 ' + stage)
      continue
    }
    const content =
      '#!/bin/sh\n# managed by agent-workflow\nif [ -f .agent-workflow/config.yaml ] || [ -f .agent-workflow/config.json ]; then\n  agent-workflow check ' +
      stage +
      '\nfi\n'
    const existing = fs.lstatSync(dst, { throwIfNoEntry: false })
    if (existing) {
      const legacy = content.replace('[ -f .agent-workflow/config.yaml ] || ', '')
      if (existing.isFile() && [legacy, content].includes(text(dst))) {
        if (remove) fs.unlinkSync(dst)
        else if (text(dst) === legacy) save(dst, content, 0o755)
      } else console.warn('保留现有钩子 ' + stage)
    } else if (!remove) save(dst, content, 0o755)
  }
}

export function check(r: Repo, c: Config, stage: Stage, input = '') {
  if (!stages.includes(stage)) throw Error('未知检查阶段')
  if (stage === 'pre-commit') {
    const names = git(
      r.root,
      '-c',
      'core.quotepath=false',
      'diff',
      '--cached',
      '--diff-filter=AM',
      '--name-only',
      '-z',
    ).split('\0')
    for (const f of names.filter(
      (n) =>
        n === 'AGENTS.md' ||
        n === meta + '/WORKFLOW.md' ||
        managedSkillDoc(r, n) ||
        ([records.notes, ...records.legacyNotes].some((dir) => n.startsWith(dir + '/')) && n.endsWith('.md')),
    )) {
      const content = git(r.root, 'show', ':' + f)
      if (Buffer.byteLength(content) > c.documents.noteBudgetKiB * 1024) throw Error(f + ' 超出文档容量')
      const added = git(r.root, 'diff', '--cached', '-U0', '--', f)
      if (/^\+\s*(?:#+\s*|[-*]\s*)?20\d\d[-/.]\d{1,2}[-/.]\d{1,2}/m.test(added))
        throw Error(f + ' 请直接修改现行规则，避免按日期追加')
    }
  }
  if (stage === 'pre-push' && c.preferences.excludeDelivery.length) {
    input = input.trim()
    const ranges = input
      ? input.split(/\r?\n/).map((line) => {
          const [, local, , remote] = line.split(/\s+/)
          if (!/^[0-9a-f]{40,64}$/.test(local) || !/^[0-9a-f]{40,64}$/.test(remote))
            throw Error('无法读取推送范围')
          return /^0+$/.test(local) ? '' : /^0+$/.test(remote) ? local : remote + '..' + local
        })
      : ['HEAD']
    for (const range of ranges.filter(Boolean)) {
      const bad = git(
        r.root,
        '--literal-pathspecs',
        'log',
        '--format=%h',
        '--full-history',
        '-1',
        range,
        '--',
        ...c.preferences.excludeDelivery,
      )
      if (bad) throw Error('待交付提交含禁止路径，请检查 ' + bad)
    }
  }
  for (const [exe, ...args] of c.checks[stage] || []) {
    const result = spawnSync(exe, args, { windowsHide: true, cwd: r.root, stdio: 'inherit', shell: false })
    if (result.status !== 0) throw Error(stage + ' 检查未通过：' + exe + ' ' + (result.error?.message || ''))
  }
}
export function worktree(r: Repo, branch: string, dst: string, base = 'HEAD', checkUpstream = false) {
  if (!branch || !dst || [branch, dst, base].some((a) => a.startsWith('-')))
    throw Error('worktree <新分支> <目标路径> [起点]')
  git(r.root, 'check-ref-format', '--branch', branch)
  const head = git(r.root, 'rev-parse', '--verify', '--end-of-options', base + '^{commit}')
  if (checkUpstream) {
    const local = git(r.root, 'rev-parse', '--symbolic-full-name', base)
    if (local.startsWith('refs/heads/')) {
      const up = git(r.root, 'for-each-ref', '--format=%(upstream)', local).split('\n')[0]
      if (up && Number(git(r.root, 'rev-list', '--count', head + '..' + up)))
        throw Error('起点落后于 ' + up + '，请核对后重新选择起点')
    }
  }
  const target = path.resolve(dst)
  if (fs.existsSync(target)) throw Error('目标目录已存在')
  git(r.root, 'worktree', 'add', '-b', branch, target, head)
  console.log(target, head)
  if (!hasConfig(target)) console.warn('该提交中没有工作流配置，请在新 worktree 中单独 init。')
}
