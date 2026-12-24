import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { parse as yaml, parseDocument, isSeq } from 'yaml'
import { file, git, json, text, type Repo } from './workspace.js'

export const cometBin = fileURLToPath(import.meta.resolve('@rpamis/comet/bin/comet.js'))
const pkg = path.resolve(cometBin, '../..')
export const cometVersion = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8'))
  .version as string

export function official(args: string[]) {
  const result = spawnSync(process.execPath, [cometBin, ...args], { windowsHide: true, stdio: 'inherit' })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
}

// The adapter never writes Runtime files or evaluates command text from a task.
export function nativeJson(r: Repo, args: string[], input?: object): unknown {
  const proc = spawnSync(process.execPath, [cometBin, 'native', ...args, '--project-root', r.root, '--json'], {
    cwd: r.root, windowsHide: true, encoding: 'utf8', timeout: 60000,
    maxBuffer: 32 * 1024 * 1024, input: input && JSON.stringify(input),
  })
  if (proc.error || proc.status !== 0) throw Error('Comet ' + args[0] + ' 未完成，请先核对官方状态和当前会话')
  try {
    const envelope = JSON.parse(proc.stdout)
    if (envelope.exitCode === 0 && envelope.command === args[0] && envelope.data) return envelope.data
  } catch { /* Never relay a raw runtime envelope containing private claim tokens. */ }
  throw Error('Comet 返回了无法核实的任务状态')
}
function guideLanguage() {
  try {
    const root = git(process.cwd(), 'rev-parse', '--show-toplevel')
    const file = path.join(root, '.comet', 'config.yaml')
    if (fs.existsSync(file)) return yaml(text(file))?.native?.language ?? 'en'
  } catch {
    /* The bundled guides also work outside a project. */
  }
  return 'en'
}
export function references(language = guideLanguage()) {
  const dir = path.join(pkg, 'assets', language === 'zh-CN' ? 'skills-zh' : 'skills')
  const native = path.join(dir, 'comet-native')
  const result: Record<string, string> = {
    comet: path.join(dir, 'comet', 'SKILL.md'),
    native: path.join(native, 'SKILL.md'),
    platform: path.join(dir, 'comet', 'reference', 'platform-execution.md'),
  }
  for (const name of fs.readdirSync(path.join(native, 'reference')).sort()) {
    if (name.endsWith('.md')) result[name.slice(0, -3)] = path.join(native, 'reference', name)
  }
  return result
}
export function guide(args: string[]) {
  const [topic] = args,
    language = guideLanguage(),
    docs = references(language)
  if (!topic || topic === '--json')
    return console.log(json({ version: cometVersion, language, topics: docs }))
  if (!Object.hasOwn(docs, topic)) throw Error('可用的官方指引 ' + Object.keys(docs).join(', '))
  process.stdout.write(fs.readFileSync(docs[topic]))
}

export function projectConfig(r: Repo) {
  const cfg = file(r.root, '.comet/config.yaml')
  return fs.existsSync(cfg) ? (yaml(text(cfg)) ?? {}) : null
}
export function artifactRoot(r: Repo, project = projectConfig(r)) {
  const root = project?.native?.artifact_root ?? 'docs'
  if (typeof root !== 'string' || !root.trim() || path.isAbsolute(root) || root.split(/[\\/]/).includes('..'))
    throw Error('Comet 文档根目录须位于当前项目中')
  return path.posix.normalize(root.replaceAll('\\', '/')).replace(/\/$/, '')
}
export function archives(r: Repo) {
  const project = projectConfig(r)
  const root = artifactRoot(r, project)
  const layout = project?.classic?.artifact_layout
  const classic =
    layout === 'docs' ? ['docs/openspec'] : layout === 'legacy' ? ['openspec'] : ['openspec', 'docs/openspec']
  return [
    { dir: path.posix.join(root, 'comet/archive'), kind: 'Native', document: 'brief.md' },
    ...classic.map((p) => ({ dir: p + '/changes/archive', kind: 'Classic', document: 'proposal.md' })),
  ]
}

// Only the explicit deep lookup crosses the public Comet CLI boundary.
export type KnowledgeScope = { path?: string; phase?: string; operation?: string }
export function searchLocal(r: Repo, task: string, scope: KnowledgeScope): { source: string; content: string }[] {
  // Comet defaults to local without a project file. An existing file must opt into local explicitly.
  const project = projectConfig(r)
  if (project !== null && project.knowledge?.provider !== 'local')
    throw Error('深查仅使用本地 Comet，请核对 knowledge.provider 或直接查项目文档。')
  const args = [cometBin, 'knowledge', 'query', '.', '--task', task, '--json']
  for (const key of ['path', 'phase', 'operation'] as const) {
    const value = scope[key]
    if (value) args.push('--' + key, value)
  }
  const result = spawnSync(process.execPath, args, {
    cwd: r.root, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024,
  })
  if (result.status !== 0 || result.error) throw Error('Comet 深查未完成，请核对本地配置并直接查项目文档。')
  const response = JSON.parse(result.stdout)
  const rows: unknown = response.result?.results
  if (
    response.provider !== 'local' ||
    !Array.isArray(rows) ||
    rows.some((row) => typeof row?.source !== 'string' || typeof row?.content !== 'string')
  )
    throw Error('无法确认本地 Comet 结果，请核对项目文档')
  if (response.diagnostics?.length || response.result.diagnostics?.length || response.result.truncated)
    console.warn('Comet 检索可能不完整，请用 history 或核对原文。')
  return rows.slice(0, 3).map(({ source, content, record, memory }) => {
    // Comet may render the same text as both the summary and the entire body.
    const summary = record?.summary ?? memory?.body
    if (
      typeof summary === 'string' &&
      (content === summary + '\n' + summary || content === summary + '\n\n' + summary)
    )
      content = summary
    // A model fact can outlive a rename, even after a rebuild. Never guess its new location.
    const ref = source.split('#')[0]
    if (Array.isArray(record?.applicablePaths) && record.applicablePaths.includes(ref)) {
      try {
        if (!fs.existsSync(file(r.root, ref))) source = '依据缺失 ' + source
      } catch {
        source = '依据待核对 ' + source
      }
    }
    return { source, content }
  })
}

// Opt-in only. No implicit project initialization, provider change or replacement of user lists.
export function connectLocal(r: Repo, patterns: string[]) {
  const name = '.comet/config.yaml'
  const cfg = file(r.root, name)
  if (!fs.existsSync(cfg)) throw Error('未接入 Comet，普通记录可直接使用')
  const input = fs.readFileSync(cfg, 'utf8')
  const doc = parseDocument(input)
  const k = ['knowledge', 'local', 'include']
  if (
    doc.errors.length ||
    doc.warnings.length ||
    doc.get('schema') !== 'comet.project.v1' ||
    doc.getIn(['knowledge', 'provider']) !== 'local'
  )
    throw Error('请先核对本地 Comet 项目配置，保留原设置')
  const current = doc.getIn(k, true)
  if (current !== undefined && !isSeq(current)) throw Error('请核对 knowledge.local.include 列表')
  const before = doc.toJS({ maxAliasCount: 0 })
  const existing: unknown[] = before.knowledge.local?.include ?? []
  if (existing.some((item) => typeof item !== 'string')) throw Error('请核对已有知识来源')
  const added = patterns.filter((p) => !existing.includes(p))
  if (!added.length) return []
  if (current) {
    for (const p of added) doc.addIn(k, p)
  } else doc.setIn(k, patterns)
  const after = doc.toString({ lineWidth: 0 }).replace(/\n/g, input.includes('\r\n') ? '\r\n' : '\n')
  before.knowledge.local ??= {}
  before.knowledge.local.include = [...existing, ...added]
  if (!isDeepStrictEqual(yaml(after), before)) throw Error('配置有其他变化，未保存')
  return [{ name, before: input.replace(/^\uFEFF/, ''), after }]
}
