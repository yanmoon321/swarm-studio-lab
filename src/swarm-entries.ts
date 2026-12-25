import { hash } from './workspace.js'
import { probeModule } from './swarm-native-probe.js'
import { sourceBundle } from './swarm-work.js'

// A public adapter may be a useful test target without being writable.
// Only the caller can authorize it. Bind the exact export, return encoding
// and original bytes, even for an unpublished candidate or a later retry.
export function bindEntries(root: string, names: readonly string[] | undefined, language: string | undefined,
  writable: readonly string[], inventory: readonly string[] | undefined, expected?: string, wide = false) {
  if (!names?.length && !expected) return
  if (!names?.length || names.length > 6 || !language || (!inventory && !expected))
    throw Error('独立只读入口缺少明确的来源授权')
  const entries = names.map(item => {
    const match = /^([^#\r\n]+)#([a-zA-Z]\w{0,95})(:tuple)?$/.exec(item)
    if (item.length > 240 || !match || match[0] !== item || !probeModule(match[1],language) ||
        (match[3] && language !== 'python') || (inventory && !inventory.includes(match[1])) ||
        writable.includes(match[1])) throw Error('只读入口需要选中且不可写的模块和明确导出名')
    return {module:match[1],member:match[2],tuple:!!match[3]}
  })
  if (new Set(entries.map(e => e.module+'#'+e.member)).size !== entries.length)
    throw Error('只读入口重复')
  const files = [...new Set(entries.map(e=>e.module))]
  function stamp(dir:string) {
    const view = sourceBundle(dir,files,wide)
    if (!view) throw Error('只读入口缺失或不可核对')
    return hash(JSON.stringify([names,view]))
  }
  const digest = stamp(root)
  if (expected !== undefined && digest !== expected) throw Error('原始只读入口发生了变化')
  return {
    files, entries, policy:{names:[...names],digest},
    check(dir:string) {
      if (stamp(root) !== digest || stamp(dir) !== digest) throw Error('只读入口内容发生了变化')
    },
    guide: '另可实测以下只读入口，仅限指定的文件和导出。'+
      (entries.some(e=>e.tuple) ? 'tuple 为 true 时必须实际返回 Python 元组，按数组下标或完整 JSON 数组核对。' : '')+
      JSON.stringify(entries),
  }
}
