import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { file, meta } from './workspace.js'
import { git } from './swarm-checkout.js'

// Only explicitly authorized, preinstalled project dependencies. Never use
// package manager hooks, a store path supplied by a workspace, or PATH shims.
function manifests(root: string, local?: Map<string,string>) {
  const names = git(root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
    ':(glob)**/package.json', ':(glob)**/pnpm-lock.yaml', ':(glob)**/pnpm-workspace.yaml',
    ':(glob)**/package-lock.json', ':(glob)**/yarn.lock', ':(glob)**/npm-shrinkwrap.json',
    ':(top,exclude,icase,literal)' + meta).split('\0').filter(Boolean).sort()
  if (!names.includes('package.json') || !names.some(n =>
    ['pnpm-lock.yaml','package-lock.json','npm-shrinkwrap.json','yarn.lock'].includes(n)) ||
    names.length > 4096) throw Error('只读依赖需要根清单与锁文件')
  const h = createHash('sha256')
  const pnpm = local && names.includes('pnpm-workspace.yaml') && names.includes('pnpm-lock.yaml')
  let bytes = 0
  for (const name of names) {
    const p = file(root, name)
    const st = fs.lstatSync(p)
    if (!st.isFile() || st.nlink !== 1 || (bytes += st.size) > 32 * 1024 * 1024)
      throw Error('依赖清单无效或超限')
    const data = fs.readFileSync(p)
    h.update(name + '\0' + st.size + '\0').update(data)
    // Only a package manifest already covered by BOTH sides of the existing
    // check can identify a local alias. Never infer more files from YAML.
    if (pnpm && name.endsWith('/package.json') && !/(^|\/)node_modules\//i.test(name)) {
      try {
        const pkg = JSON.parse(data.toString('utf8'))?.name
        if (typeof pkg === 'string' && pkg.length <= 214 &&
            /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg))
          local.set(path.dirname(p), pkg)
      } catch { /* An unreadable package name cannot authorize a link. */ }
    }
  }
  return h.digest('hex')
}

function identity(dir: string) {
  const st = fs.lstatSync(dir, {bigint:true})
  if (!st.isDirectory() || fs.realpathSync.native(dir) !== dir)
    throw Error('只读依赖根必须是实体目录')
  return [st.dev, st.ino, st.mtimeNs, st.ctimeNs].join(':')
}

export function nodeDependencies(project: string) {
  const dir = file(project, 'node_modules')
  let ignored = false
  try { ignored = git(project, 'check-ignore', '--', 'node_modules/').trim() === 'node_modules/' }
  catch { /* Not ignored, unreadable, or not a Git worktree. */ }
  if (!ignored || git(project, 'ls-files', '--cached', '-z', '--', 'node_modules'))
    throw Error('只读依赖目录必须由 Git 忽略')
  const version = identity(dir)
  const workspaces = process.platform === 'win32' ? new Map<string,string>() : undefined
  const digest = manifests(project,workspaces)
  const fingerprint = createHash('sha256').update(version + '|' + digest).digest('hex')
  function check(candidate?: string) {
    if (version !== identity(dir) || digest !== manifests(project))
      throw Error('项目依赖或清单已变化，请重新派发')
    if (candidate) {
      if (fs.lstatSync(path.join(candidate,'node_modules'), {throwIfNoEntry:false}) ||
          git(candidate, 'ls-files', '--cached', '--others', '-z', '--',
            ':(glob,icase)**/node_modules', ':(glob,icase)**/node_modules/**') || digest !== manifests(candidate))
        throw Error('候选包含同名依赖或清单已变化，拒绝复用')
    }
  }
  return { dir, fingerprint, check, workspaces:workspaces?.size ? workspaces : undefined }
}
export type NodeDependencies = ReturnType<typeof nodeDependencies>
