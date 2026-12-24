import { Lexer, type Token } from 'marked'
import { checkName, safeRelativePath, type Work } from './swarm-work.js'

// Only unambiguous, imperative checks become hard requirements. Examples,
// negative instructions and open-ended commands stay with the reviewer.
function requiredChecks(goal: string, allowBare = true) {
  const result = new Set<string>()
  for (const clause of goal.split(/[。！？；，,;!?\n]/)) {
    const text = clause.trim().replace(/^[*-]\s+/, '').replace(/(?<!\.)\.$/, '')
    const directive = text
      .replace(/^(?:请)?(?:(?:仅|只)?由)?(?:独立)?(?:验收者|验证者|验收人|验收代理|verifier)\s*/i, '')
      .replace(/^(?:双方成果|两份代码)(?:汇总|合并)后/, '合并后')
    const instruction = directive.match(
      /^(?:(?:请|请在)?(?:最终|最后|合并后|集成)?(?:验收|验证|检查|测试)?(?:时|阶段|命令|要求|标准)?(?:必须|务必|需要|需|统一|请|实际|先|再|并)*(?:运行|执行|跑通|跑|确保)|(?:集成|最终)?(?:验收|验证|检查|测试)(?:命令|要求|标准)?|(?:(?:please|must|finally)\s+)?(?:run|execute|verify|integration check|acceptance test))\s*[:：]?\s*(.+)$/i,
    )
    if (!instruction) {
      const command = allowBare && text === goal.trim() && checkName(text)
      if (command) result.add(command)
      continue
    }
    const body = instruction[1]
      .replace(/^(?:(?:统一|必须|请)?(?:运行|执行)|run\s+)\s*/i, '')
      .replace(/\s*(?:并确认通过|且必须通过|必须通过|通过|验收)$/, '')
    for (const part of body.split(/(?:以及|并运行|并执行|和|、|\s+and\s+)/)) {
      const command = checkName(part.trim().replace(/^`([^`]+)`$/, '$1'))
      if (command) result.add(command)
    }
  }
  return result
}

// Only explicit instructions in the caller-selected document can add gates.
// Let marked distinguish prose and lists from quoted examples, code and HTML.
// Ambiguous steps are still visible to the independent reviewer.
function documentChecks(source: string) {
  const optional = /示例|样例|举例|例子|例如|比如|参考|可选|建议|酌情|按需|必要时|需要时|如果|若|仅当|仅在|当.+时|如有|如需|如遇|除非|否则|条件执行|无需|不必|不要|不得|禁止|可以|\b(?:examples?|samples?|optional|if|unless|when|otherwise|may|can|never|not)\b/i
  const prose: string[] = []
  function inline(tokens: Token[]): string {
    return tokens.map(t => {
      if (t.type === 'text') return t.text
      if ((t.type === 'em' || t.type === 'strong') && t.tokens) return inline(t.tokens)
      if (t.type === 'codespan' && checkName(t.text)) return t.raw
      return '…'
    }).join('')
  }
  function visit(tokens: Token[]) {
    let skippedDepth = 0, skipNext = false
    for (const token of tokens) {
      if (token.type === 'heading') {
        if (!skippedDepth || token.depth <= skippedDepth)
          skippedDepth = optional.test(token.text) ? token.depth : 0
        skipNext = false
      } else if (!skippedDepth && token.type !== 'space') {
        const skip = skipNext
        skipNext = false
        if (skip) continue
        if (token.type === 'list') {
          for (const item of token.items) visit(item.tokens)
        } else if ((token.type === 'paragraph' || token.type === 'text') && token.tokens) {
          for (const sentence of inline(token.tokens).split(/[。！？；;!?]|(?<!\.)\.(?=\s)/)) {
            if (!optional.test(sentence)) prose.push(sentence)
            else if (/[：:,，]\s*$/.test(sentence) || token.type === 'text') skipNext = true
          }
        }
      }
    }
  }
  visit(Lexer.lex(source))
  return requiredChecks(prose.join('\n'), false)
}

function changed(work: Work) {
  const file = work.file
  if (!file || file.length > 120 || !/^[\p{L}\p{N}_. /-]+$/u.test(file) || !safeRelativePath(file))
    return
  // No source text is copied into instructions, including comments and secrets.
  const ranges = [...work.detail.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/gm)]
    .slice(0, 3)
    .map((h) => h[1])
  return file + (ranges.length ? ' L' + ranges.join(',') : '')
}

function outcome(work: Work) {
  if (work.kind === 'blocked') return '受阻'
  if (work.kind !== 'error' && work.kind !== 'result') return
  const match = /^(.{1,80}) · 退出码 (-?\d{1,10})$/.exec(work.detail)
  if (!match) return work.kind === 'error' ? '工具失败' : undefined
  const labels = ['JS 测试', '前端测试', '静态检查', '执行命令', '查阅项目', '修改文件', 'Node 内联脚本']
  const label = checkName(match[1]) ?? (labels.includes(match[1]) ? match[1] : '命令')
  return label + ' 退出码 ' + match[2] + (work.kind === 'error' ? '（失败）' : '')
}

type Member = { edits: string[]; outcomes: string[]; reads: number }

export function evidence(goal: string, context?: string) {
  const required = requiredChecks(goal)
  if (context) for (const command of documentChecks(context)) required.add(command)
  // Only known literal entry points, never interpolate arbitrary shell text.
  const entries = [...required].flatMap(cmd => /^node (?:check|verify|test)\.[cm]?js$/.test(cmd) ? [cmd.slice(5)] : [])
  const checked = new Map<string, boolean>()
  const members = new Map<string, Member>()
  let probe: boolean | undefined
  function probeError() {
    if (!probe) return probe === false ? '独立边界断言未通过' : '缺少独立边界断言的执行证据'
    return undefined
  }
  return {
    required: [...required],
    begin(name: string) {
      if (name === 'verifier') {
        // A fix, user intervention or retry starts a new verification barrier.
        checked.clear()
        probe = undefined
      } else if (name !== 'coordinator') {
        const edits = members.get(name)?.edits ?? []
        members.delete(name)
        members.set(name, { edits, outcomes: [], reads: 0 })
      }
    },
    observe(name: string, work: Work) {
      const member = members.get(name)
      if (!member) return
      if (work.kind === 'read') member.reads++
      if (work.kind === 'diff' || (work.kind === 'write' && work.file)) {
        const edit = changed(work)
        if (edit) member.edits = [...member.edits.filter((v) => v !== edit), edit].slice(-3)
      } else {
        const event = outcome(work)
        if (event) member.outcomes = [...member.outcomes, event].slice(-4)
      }
    },
    brief(fullView = false, sandboxed = false) {
      const notes: string[] = [
        (fullView ? '独立逐行审查所附完整对照，缺失或可疑处补查。' : '首批并查范围、完整差异和测试。') +
        (sandboxed ? '运行时负责必验命令。核对退出码并独立审查。' : '在合并项目根目录执行下列检查，保留退出码。依赖按序。'),
      ]
      if (required.size) notes.push('本轮必验命令 ' + [...required].join('、'))
      notes.push(
        '独立审查实现与接口，风险、缺项或冲突须补测说明。作者记录仅供定位，缺证或检查失败不得通过。',
      )
      for (const [name, member] of [...members].slice(-6)) {
        const items = [...member.edits, ...member.outcomes]
        if (member.reads) items.push('查阅 ' + member.reads + ' 次')
        if (items.length) notes.push('@' + name + ' ' + JSON.stringify(items))
      }
      return notes.join('\n').slice(0, 3000)
    },
    check(command: string, ok: boolean) {
      if (required.has(command)) checked.set(command, ok)
    },
    nodeScript: entries.length > 0,
    entries,
    probe(ok: boolean) {
      // An unrelated successful assertion must not hide a failed case.
      probe = probe !== false && ok
    },
    verify(requireProbe = false) {
      const errors: string[] = []
      for (const command of required) {
        if (!checked.has(command)) errors.push(command + ' 未取得执行证据')
        else if (!checked.get(command)) errors.push(command + ' 未通过')
      }
      const issue = requireProbe && probeError()
      if (issue) errors.push(issue)
      if (errors.length) throw Error('验收未通过，' + errors.join('，'))
      return [...required]
    },
    // A shell-only adapter can attest to the independent probe. Never mark
    // unrelated CLI commands as observed when there is no event stream.
    verifyProbe() {
      const issue = probeError()
      if (issue) throw Error('验收未通过，' + issue)
    },
  }
}
