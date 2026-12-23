import fs from 'node:fs'
import path from 'node:path'
import { active, jobs } from './jobs.js'
import { file, git, locked, save, type Repo } from './workspace.js'

// Copy durable data once. Old versions keep their originals, never live locks or approval tickets.
export function migrateState(r: Repo) {
  const state = path.join(r.shared, 'agent-workflow')
  const marker = path.join(r.state, 'migrated')
  if (!fs.lstatSync(state, { throwIfNoEntry: false })?.isDirectory() || fs.existsSync(marker)) return
  if (jobs({ ...r, state }).some(active)) throw Error('旧版派发仍在运行，结束后再更新')
  for (const name of ['local.json', 'executor.json', 'executors.json', 'runs', 'hosts']) {
    const src = path.join(state, name)
    if (!fs.existsSync(src)) continue
    fs.cpSync(src, file(r.state, name), {
      recursive: true,
      force: false,
      filter: (f) => !fs.lstatSync(f).isSymbolicLink(),
    })
  }
  save(marker, '2.4.1\n')
}

// Use the legacy lock until a complete state directory is published on the destination volume.
// Never transfer one-shot confirmations, assessments, live locks or process authority.
function transfer(r: Repo) {
  if (
    git(
      r.state,
      'ls-files',
      '--',
      ':(icase)local.yaml',
      ':(icase)local.json',
      ':(icase)executor.json',
      ':(icase)executors.json',
    )
  )
    throw Error('旧本机配置已纳入 Git，不能迁移为可信本机设置。请先核对跟踪范围。')
  fs.mkdirSync(path.dirname(r.external), { recursive: true, mode: 0o700 })
  const tmp = fs.mkdtempSync(r.external + '.import-')
  try {
    for (const name of [
      'local.yaml',
      'local.json',
      'executor.json',
      'executors.json',
      'runs',
      'hosts',
      'backups',
      'migrated',
    ]) {
      const source = file(r.state, name)
      if (!fs.existsSync(source)) continue
      fs.cpSync(source, file(tmp, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter(p) {
          const st = fs.lstatSync(p)
          if (!st.isDirectory() && !st.isFile()) throw Error('请先核对旧运行目录中的特殊文件 ' + p)
          return true
        },
      })
    }
    fs.renameSync(tmp, r.external)
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true })
  }
}

export function withInstallationLock<T>(r: Repo, action: string, apply: (current: Repo) => T) {
  return locked(r.state, () => {
    if (r.state === r.external || action === 'uninstall') return apply(r)
    if (jobs(r).some((j) => active(j) || j.status === 'review')) {
      console.warn('先处理所有工作树的运行或待复查任务，再执行 update。')
      return 'deferred' as const
    }
    transfer(r)
    console.log('本机数据已迁至 ' + r.external + '，旧运行目录仅保留作备份。')
    return locked(r.external, () => apply({ ...r, state: r.external }))
  })
}
