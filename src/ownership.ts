import * as path from 'node:path'
import { file, repo, type Repo } from './workspace.js'

// The coordinator supplies path groups directly. Never enumerate or open task files here.
function literal(r: Repo, item: string) {
  if (!item.trim() || /[*?<>|]/.test(item)) throw Error('负责路径请列出实际文件或目录，不能使用通配符')
  return path.relative(r.root, file(r.root, item)).split(path.sep).join('/')
}
export function checkParallel(r: Repo, args: string[]) {
  const groups: string[][] = []
  for (const arg of args) {
    if (arg === '--group') groups.push([])
    else {
      if (!groups.length || arg.startsWith('--')) throw Error('每组负责路径前须写 --group')
      groups.at(-1)!.push(literal(r, arg))
    }
  }
  if (groups.length < 2 || groups.some((g) => !g.length))
    throw Error('用法：check-task --parallel --group 路径... --group 路径...')
  groups.forEach((group, index) => {
    for (let j = 0; j < index; j++) disjoint(groups[j], group)
  })
}

export function ownership(r: Repo, paths: string[]) {
  return [...new Set(paths.map((item) => literal(r, item)))]
}
const canonical = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name)
export function covers(scope: string[], name: string) {
  return scope.some((p) => (canonical(name) + '/').startsWith(canonical(p) + '/'))
}
export function disjoint(left: string[], right: string[]) {
  for (const a of left)
    for (const b of right)
      if (covers([a], b) || covers([b], a))
        throw Error('负责路径重叠（' + a + ' 与 ' + b + '）。共享文件交给一个执行者，其他任务按需等待。')
}

// Resolve each task in its own linked checkout. Never create, switch or merge a branch here.
export function inWorktree(main: Repo, name: string) {
  const full = path.resolve(main.root, name)
  const target = repo(path.dirname(full))
  if (path.relative(target.shared, main.shared) !== '' || target.state !== main.state)
    throw Error('并行写入仅使用当前仓库的关联工作树')
  const task = path.relative(target.root, full)
  file(target.root, task)
  return { tree: { ...target, host: main.host }, task }
}

type Delivery = { id: string; root: string; status: string; readOnly: boolean; owns?: string[] }

// An empty write scope means the caller cannot guarantee which paths it may change.
export function pendingConflict(history: Delivery[], root: string, paths: string[]) {
  return history.find(
    (j) =>
      j.root === root &&
      !j.readOnly &&
      j.status === 'review' &&
      (!j.owns?.length ||
        !paths.length ||
        paths.some((p) => covers(j.owns!, p) || j.owns!.some((f) => covers([p], f)))),
  )
}
