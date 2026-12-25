import { coverage } from './swarm-contract.js'
import { checkName } from './swarm-work.js'

// A separate per-call ledger. Only the orchestrator can append actual L1 and
// probe results. Keep submitted inputs and tool outputs off the public board.
// The reviewer selects the supporting measurement or describes a manual
// method, and always supplies a concrete finding for each K.
// The immutable requirement is the expectation, never a verifier paraphrase.
export function measurements(rules: string[], required: string[], owners: Map<string, readonly string[]>,
  evidence?: (index:number) => {module:string; method:string} | undefined,
  moduleRules: readonly string[] = []) {
  const ids = rules.map((_,i) => 'K' + (i+1))
  const commands = new Map<string,number>()
  const assignment = new Map(owners)
  const assigned = [...assignment.values()].flat()
  let publication = '', files: string[] = [], count = 0, failed = false
  if (!ids.length || !required.length || new Set(required).size !== required.length ||
      required.some(command => checkName(command) !== command) ||
      !assigned.length || new Set(assigned).size !== assigned.length)
    throw Error('缺少可核对的约束、分工或必验清单')
  return {
    bind(key: string, names: string[]) {
      if (publication || !/^[a-f0-9]{64}$/.test(key) || names.some(p => !assigned.includes(p)) ||
          new Set(names).size !== names.length) throw Error('验收候选绑定无效')
      publication = key
      files = [...names]
    },
    check(name: string, code: number, ms: number) {
      if (!publication || !required.includes(name) || commands.has(name) ||
          !Number.isSafeInteger(ms) || ms < 0) throw Error('必验记录与本轮不符')
      if (code !== 0) failed = true
      commands.set(name,ms)
    },
    sample(row: {passed: boolean; first?: number; last?: number; count?: number}) {
      if (!publication || !row.passed || !Number.isSafeInteger(row.count) || !row.count ||
          row.count < 1 || row.count > 16 || row.first !== count+1 || row.last !== count+row.count)
        failed = true
      else count += row.count
    },
    complete(raw: string, current?: string) {
      const reply = JSON.parse(raw)
      const { findings, approved } = reply
      delete reply.findings
      delete reply.approved
      if (reply.blocked || reply.to.length) return JSON.stringify(reply)
      if (failed || !publication || current !== publication || commands.size !== required.length || !count)
        throw Error('本轮实测不完整、失败或候选已变更')
      if (approved !== true || !findings || typeof findings !== 'object' || Array.isArray(findings) ||
          Object.keys(findings).length !== ids.length || Object.hasOwn(reply,'checks'))
        throw Error('验收者未逐项确认本轮结论')
      const cited = new Set<string>()
      const checks = ids.map((id,i) => {
        const item = findings[id]
        if (!item || !Object.hasOwn(item,'method') || !Object.hasOwn(item,'observed') ||
            Object.keys(item).length !== 2) throw Error(id + ' 缺少独立方法与实测')
        let method = item.method
        if (typeof method === 'number') {
          const row = Number.isSafeInteger(method) && method >= 1 && method <= count && evidence?.(method)
          if (!row || (moduleRules.length && row.module !== moduleRules[i]))
            throw Error(id + ' 缺少本轮对应模块的新独立实测')
          const fact = String(item.observed).normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'')
          if (cited.has(fact)) throw Error('实测序号不能代替不同的逐项依据')
          cited.add(fact)
          method = row.method
        } else if (evidence && typeof method === 'string' && /^\s*#?\d+\s*$/.test(method))
          throw Error(id + ' 实测序号须为整数')
        return { id, expected:rules[i], method, observed:item.observed, passed:true }
      })
      // Preserve the same coverage validator even when a source line reference
      // makes two otherwise identical methods look different.
      if (new Set(checks.map(c => JSON.stringify([c.method,c.observed]).normalize('NFKC')
        .toLowerCase().replace(/[\s\p{P}]/gu,''))).size !== ids.length)
        throw Error('缺少不同的逐项依据')
      coverage(rules,checks)
      const byOwner = [...assignment].map(([owner,paths]) => owner+'='+paths.join(',')).join('、')
      const measured = required.map(cmd => cmd + ' 退出码 0（' + commands.get(cmd) + ' ms）').join('、')
      reply.message = ['A1: '+byOwner+' · '+measured+' · 独立样本 '+count+' 例通过',
        '候选 '+publication.slice(0,24)+' · 写回 '+files.length+' 项',
        reply.message.trim().replace(/^A1[:：]\s*/,'')].join('\n')
      return JSON.stringify({...reply,checks})
    },
  }
}

// Only explicit completion becomes a machine-authored message. The ordinary
// reply path retains all routing, risk disclosure and blocking semantics.
export function delivery(raw: string, receipt: () => string) {
  const result = JSON.parse(raw)
  if (!result || Object.keys(result).length !== 1 || !Object.hasOwn(result,'delivery'))
    throw Error('作者回执格式无效')
  const detail = result.delivery
  if (detail === 'done') return JSON.stringify({
    message:receipt(), to:[], blocked:false, intent:'info', replyTo:null,
  })
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw Error('作者缺少具体回复')
  return JSON.stringify(detail)
}
