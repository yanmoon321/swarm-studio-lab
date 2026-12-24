import type { Activity } from '../web/protocol.js'

type Row = Activity & { seq: number }
type Post = Extract<Row, { type: 'post' }>

// Apply checks only to explicit team-wide requirements. A request to work
// in parallel, or to consult someone if needed, is not such a requirement.
function requirements(text: string) {
  let proposal = false, feedback = false, finalRead = false, reread = false, early = false
  for (const sentence of text.split(/[\n。！？；;]|[.!?]\s/)) {
    const everyone = /每人|人人|每(?:位|个|名)(?:开发者|成员|代理)|全员|互相|相互|(?:开发者|成员)(?:都|均)|\b(?:each|every|all)\s+(?:developer|member|worker|agent)s?\b/i.test(sentence)
    for (const clause of sentence.split(/[，,]/)) {
      if (/无需|不用|不必|禁止|不得|不要求|不需要|按需|必要时|可以|可选|酌情|仅在|有分歧|若有|如有|只反馈差异|\b(?:optional|may|if needed|do not|not required)\b/i.test(clause)) continue
      if (everyone && /(?<!开)发(?:送|起)?.{0,22}(?:提案|消息|问题|约定)|提出.{0,12}(?:接口|方案)|swarm_post|\b(?:send|post|share)\b.{0,40}\b(?:proposal|message|question)\b/i.test(clause)) {
        proposal = true
        early ||= /开工|动手前|开始前|before (?:writing|coding|starting)/i.test(clause)
      }
      if (everyone && /(?:同伴|队友|成员|对方|彼此|实质|具体|互相|相互).{0,12}反馈|反馈.{0,10}(?:提案|意见|同伴)|\b(?:substantive|concrete|peer) feedback\b/i.test(clause))
        feedback = true
      if ((everyone || ((feedback || proposal) && /^\s*(?:交付|提交|结束|收尾|完成)前/.test(clause))) &&
          /(?:交付|提交|结束|收尾|完成)前.{0,18}(?:读取|读|查阅|查看|swarm_read).{0,10}(?:消息|同伴|确认)|(?:交付|提交|结束|收尾|完成)前.{0,18}swarm_read|\b(?:read|check|reread)\b.{0,35}\bbefore (?:submitting|finishing|delivery)\b/i.test(clause)) {
        finalRead = true
        reread ||= /再次|再读|再查|重新|最后一次|again|reread/i.test(clause)
      }
    }
  }
  return { proposal, feedback, finalRead, reread, early }
}

function details(rows: readonly Row[], name: string) {
  const members = new Set(rows.flatMap(r => r.type === 'receipt' ? [r.name] : []))
  if (members.size < 2 || !members.delete(name)) return
  const posts = rows.filter((r): r is Post => r.type === 'post')
  const sent = posts.filter(p => p.from === name && p.to.some(n => members.has(n)) &&
    p.message?.trim() && !/^(?:收到|已读|好的?|明白|同意|了解|ok|ack|thanks|\[已隐藏敏感内容\])[\s。.!！]*$/i.test(p.message.trim()))
  const incoming = posts.filter(p => members.has(p.from) && (p.to.includes(name) || p.to.includes('all')))
  const reads = rows.filter(r => r.type === 'seen' && r.name === name)
  const write = rows.findLast(r => r.type === 'work' && r.name === name && r.kind === 'write' && !r.file)
  // A question, an unaddressed report or an acknowledgement cannot replace
  // feedback. Only the verifier assesses the actual substance of the reply.
  const responded = sent.some(p => {
    if (p.intent === 'question') return false
    return incoming.some(q => p.to.includes(q.from) && (p.replyTo == null || p.replyTo === q.seq) &&
      reads.some(r => r.type === 'seen' && r.seq > q.seq && r.seq < p.seq && r.through >= q.seq))
  })
  return { sent, incoming, reads, write, responded }
}

export function cooperation(goal: string, rules: readonly string[], source = '') {
  const { proposal, feedback, finalRead, reread, early } = requirements([goal, source, ...rules].join('\n'))
  const instruction = [
    proposal && (early ? '动手前先' : '') + '用 swarm_post 向直接协作方提出具体约定或问题。',
    feedback && '读取同伴消息后，用 info 点名原发件人，replyTo 填原序号，说明采纳或修改的具体约定；只发初始提案或问候不算反馈。',
    finalRead && '交付前' + (reread ? '再次' : '') + '调用 swarm_read 核对已有约定，不轮询。',
  ].filter(Boolean).join('')
  const alignment = proposal && feedback && early
    ? '消费方先提语义或问题。输出方首提写完整签名、实参形态、返回、状态读写和边界样例。交叉提案以实现方首个完整签名为准，冲突读增量协商，共同决定优先。修订由提供方写“替代#序号”加差异同步各使用方，replyTo 指被回复消息。沉默不等于同意。'
    : ''
  const handoff = '只声明自己产出的签名、数据形态、状态读写和边界例。透传上游结构只引用来源，不另命名或复制字段表。' +
    '消费方先提语义需求，反馈引原序号加具体用法或差异。提供方修订以“替代#原序号：差异”开头同步各使用方，replyTo 仍指回复对象。' +
    '增量 revisions 为[原帖,修订]序号对，保留未改项，分歧协商，共同决定优先，沉默不算同意。'
  // A single tool batch can still contain distinct messages. Explicit awaits
  // keep the order visible to the daemon even with the opening files attached.
  function firstBatch(attached: boolean, localTools = false, delta = false) {
    return alignment ? [
      delta ? handoff : alignment,
      'functions.exec 每段 const swarm_post=tools.mcp__aw_swarm__swarm_post,swarm_read=tools.mcp__aw_swarm__swarm_read。',
      (localTools
        ? '首段如需查 ALL_TOOLS 当场匹配名称使用。定义留在工具侧，勿 text(ALL_TOOLS...) 回显目录或定义；歧义或错误才打印相关项。'
        : '首段如需查 ALL_TOOLS 当场查用。') +
        '先 await swarm_post({to:协作方数组,message:具体提案或问题})，' +
        (attached ? '紧接着同段 await ' : '再 Promise.allSettled 并查本人文件、接口与 ') +
        'swarm_read({waitForPeers:协作方数组})。逐项查错并输出消息，截断查 full=true。',
      '次段先 await 给原作者 info 反馈采纳或修改点（replyTo 填原序号），再改确定部分。依赖多方或有分歧可在该段末尾 await swarm_read({})，核实接口变化再自测。',
      finalRead ? '最后一次写入成功后同段并行自测、查差异、交付前' + (reread ? '再次' : '') +
        '调用 swarm_read({})。核对新消息，改后复测重读。' : '',
    ].join('') : ''
  }
  return {
    instruction: instruction + alignment,
    deltaInstruction: instruction + handoff,
    finalRead,
    batch: firstBatch(false),
    firstBatch,
    missing(rows: readonly Row[], name: string, changedAfterRead = false, reviewing = false) {
      const state = instruction && details(rows, name)
      if (!state) return []
      const issues: string[] = []
      // A completed edit can disprove the required order. A started or failed
      // edit cannot. Asking the author to post again cannot fix this fact.
      if (reviewing && early && state.sent.length && rows.some(r => r.type === 'work' &&
          r.name === name && r.kind === 'write' && r.detail === '已应用修改' && r.seq < state.sent[0].seq))
        issues.push('首次定向提案晚于已完成的写入，不得倒填，需报告受阻。')
      if (proposal && !state.sent.length) issues.push('缺少发给协作方的提案或问题，按实际进度补充，不得倒填开工时间。')
      if (feedback && !state.responded) issues.push('缺少读取后对同伴的定向实质反馈，核对原提案后以 info 回复具体约定。')
      if (finalRead && (changedAfterRead || state.reads.length < (reread ? 2 : 1) ||
          (state.write && state.reads.at(-1)!.seq < state.write.seq)))
        issues.push('交付前还需调用 swarm_read 核对消息。')
      return issues
    },
    onRead(rows: readonly Row[], name: string, through: number) {
      if (!instruction) return
      const state = details(rows, name)
      if (!state) return
      const peer = state.incoming.findLast(p => p.seq <= through)
      if (feedback && !state.responded && peer)
        return '核对 #' + peer.seq + ' 等提案，用 info 回复原作者，附 replyTo 和实际采用的约定，已处理勿重复。' +
          (early ? '若字段仅命名不同，双方均沿用输出方的首提名称，避免互相换名。已有共同决定优先。' : '')
      return finalRead ? '' : undefined
    },
  }
}
