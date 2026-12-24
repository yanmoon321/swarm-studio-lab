import { Lexer } from 'marked'

// Only top-level fenced examples are excluded. Keep raw prose, including inline paths,
// and retain the complete original text separately for hashing and the worker.
const scopeHeading = /^#{2,}\s+(?:允许修改|范围|修改|要做|涉及文件|文件归属|Scope|Files)/i
const ownership = /^(?:负责路径|Owns)[：:][ \t]*(.*)$/i
export function parseBrief(source: string) {
  let exampleOwns = false
  const text = /(?:^|\n) {0,3}(?:`{3}|~{3})/.test(source)
    ? Lexer.lex(source, { gfm: false })
        .map((t) => {
          if (t.type !== 'code' || t.codeBlockStyle === 'indented') return t.raw
          if (t.text.split(/\r?\n/).some((line: string) => ownership.test(line))) exampleOwns = true
          return '\n'
        })
        .join('')
    : source
  const ids = new Set<string>(),
    mentions = new Set<string>(),
    files = new Set<string>(),
    owns = new Set<string>()
  const links: string[] = []
  let scope = true
  let decision: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const id = line.match(/^\s*(?:[-*]\s*)?(A\d+)[：: ]/i)?.[1]
    if (id) ids.add(id.toUpperCase())
    for (const m of line.matchAll(/(?:^|[^A-Za-z0-9_\\/])(A\d+)(?![A-Za-z0-9_\\/]|\.[a-z0-9])/gi))
      mentions.add(m[1].toUpperCase())
    const ref = line.match(
      /^(?:[-*]\s*)?(?:任务书|需求文档|引用|Task|Brief)\s*[:：]\s*[`"']?([^`"'\r\n]+?\.md)[`"']?\s*$/i,
    )
    if (ref) links.push(ref[1])
    decision ??= line
      .match(/^[ \t]*(?:[-*] )?(?:拆分|不可拆分|Split|Indivisible)[：:][ \t]*(.+)$/i)?.[1]
      .trim()
    if (/^##+\s/.test(line)) scope = scopeHeading.test(line)
    const own = line.match(ownership)
    if (!own && !(scope && /^\s*(?:[-*]|\d+[.)])\s+/.test(line))) continue
    const quoted = Array.from(line.matchAll(/\x60([^\x60\n]+)\x60/g), (m) => m[1])
    if (own) {
      for (const name of quoted.length ? quoted : [own[1].trim()]) {
        owns.add(name)
        files.add(name)
      }
    } else if (!line.includes('\x60')) {
      const bare = line.match(
        /^\s*(?:[-*]|\d+[.)])\s+(?:\[[ x]\]\s+)?([^\s，、：:]+(?:\/[^\s，、：:]*|\.[a-z0-9]+))(?:\s|$|[，、：:])/i,
      )
      if (bare) files.add(bare[1])
    } else for (const name of quoted) if (!/^A\d+$/i.test(name) && !name.includes('://')) files.add(name)
  }
  return { text, ids: [...ids], links, owns: [...owns], mentions, files, decision, exampleOwns }
}
export type Brief = ReturnType<typeof parseBrief>
