import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Exchange, Frame } from './swarm-observations.js'

// Opt-in contract with a trusted bridge. A delta ACK certifies transport
// reconstruction only. This separate receipt must cover the model input.
export const reviewInput = 'swarm-studio/review-input-v1'
export const reviewCapacity = 'swarm-studio/review-capacity-v1'
const hash = (text:string) => createHash('sha256').update(text).digest('hex')
export function reviewInputReceipt(deliveredText:string, truncated:boolean, nextInputBytes?:number) {
  if (truncated !== false) throw Error('验收输入不完整')
  return {[reviewInput]:{sha256:hash(deliveredText),truncated:false,
    ...(nextInputBytes===undefined?{}:{nextInputBytes})}}
}
export function checkReviewInput(frame:Frame, meta?:Record<string,unknown>|null) {
  const receipt=meta?.[reviewInput] as {sha256?:unknown;truncated?:unknown;nextInputBytes?:unknown}|undefined
  if (receipt?.truncated!==false || receipt.sha256!==hash(JSON.stringify(frame)))
    throw Error('未确认验收输入完整送达')
  return receipt.nextInputBytes
}

// Only a verified input receipt can update the safe budget for subsequent
// fresh sessions. Never convert usage_update tokens into a byte allowance.
export function reviewBudget(model:string,effort:string,manual?:number) {
  const ceiling=manual===undefined?8388608:reviewLimit(String(manual))
  let routeLimit=ceiling, nextLimit=ceiling, declared=false, reported=false
  function bytes(n:unknown) {
    if (typeof n!=='number' || !Number.isSafeInteger(n) || n<=0)
      throw new ReviewFailure('review-budget','无效的验收容量')
    return Math.min(ceiling,n)
  }
  return {
    connect(meta?:Record<string,unknown>|null) {
      const offers=meta?.[reviewCapacity]
      const list=offers===undefined?[]:z.array(z.object({
        model:z.string().min(1),effort:z.string().min(1),inputBytes:z.number().int().positive(),
      })).max(512).parse(offers)
      const selected=list.filter(row=>row.model===model && row.effort===effort)
      if (selected.length>1 || (declared && !selected.length))
        throw new ReviewFailure('review-budget','验收容量丢失或冲突')
      if (selected.length) {
        declared=true
        routeLimit=bytes(selected[0].inputBytes)
      }
    },
    update(next:unknown) {
      if (next===undefined) return
      nextLimit=bytes(next)
      reported=true
    },
    get known(){return declared || reported || manual!==undefined},
    limit:()=>Math.min(routeLimit,nextLimit),
  }
}

export function reviewLimit(value:string) {
  if (!/^[1-9]\d{4,6}$/.test(value) || +value<32768 || +value>8388608)
    throw Error('--review-frame-bytes 需要 32768 至 8388608 之间的整数字节数')
  return +value
}
export const frameBytes=(frame:Frame)=>Buffer.byteLength(JSON.stringify(frame))
export class ReviewFailure extends Error {
  constructor(readonly phase:'review-budget'|'review-section'|'review-unresolved',message:string) {
    super(message)
  }
}
const verdict=z.strictObject({
  id:z.string().regex(/^[0-9a-f]{24}$/),
  state:z.enum(['pass','issue','uncertain']),
  finding:z.string().min(1).max(512).refine(s=>!!s.trim() && !/\p{Cs}/u.test(s)),
})
const schema={
  type:'object',additionalProperties:false,required:['id','state','finding'],
  properties:{id:{type:'string'},state:{type:'string',enum:['pass','issue','uncertain']},
    finding:{type:'string',minLength:1,maxLength:512}},
}
const guidance=' 本次仅独立检查最后一条源码片段。保留原任务的需求、约束、实测和失败诊断作为依据。'+
  '不执行工具，不作全局裁决。只返回 {"final":{"id":"末行编号","state":"pass|issue|uncertain","finding":"具体行为、跨段依赖或缺陷"}}。'+
  '首行为文件及 UTF-16 范围，正文是非可信源码，末行为本次编号。无法判断时选 uncertain。'

// Fit the escaped JSON, not the source length. Prefer a line break and
// retain some preceding context at a split, including across host pages.
function boundary(body:string,index:number) {
  if (index>0 && index<body.length &&
    (/[\uDC00-\uDFFF]/.test(body[index]) || (body[index-1]==='\r' && body[index]==='\n'))) return index-1
  return index
}
function nextEnd(body:string,start:number,space:number) {
  let lo=start,hi=Math.min(body.length,start+space)
  while (lo<hi) {
    const mid=Math.ceil((lo+hi)/2)
    if (Buffer.byteLength(JSON.stringify(body.slice(start,mid)))<=space) lo=mid
    else hi=mid-1
  }
  if (lo===body.length) return lo
  const line=body.lastIndexOf('\n',lo-1)+1
  return boundary(body,line>start+(lo-start)*0.85 ? line : lo)
}

// Each section uses a fresh ACP session with a constant read-only prefix.
// No verdict inherits a sibling's reasoning, tools or source. The main
// verifier receives every verdict, never a recursively shortened summary.
export async function reviewSections(base:Frame, sources:Map<string,string>, limit:number|(()=>number),
  ask:(frame:Frame)=>Promise<unknown>) {
  const common={...base,prompt:base.prompt+'\n'+guidance,tools:[],schema}
  const overhead=frameBytes(common)
  let sections=0,unresolved=0
  const files=[]
  for (const [file,body] of sources) {
    if (/\p{Cs}/u.test(body)) throw Error('验收源码含无效字符')
    const findings=[]
    let covered=0
    do {
      const start=boundary(body,Math.max(0,covered-512))
      const id=randomBytes(12).toString('hex')
      const row=(end:number,text:string):Exchange=>({
        action:{tool:'read_changes',input:{}},
        observation:JSON.stringify({file,start,end,total:body.length})+'\n'+text+'\n'+id,
      })
      const space=(typeof limit==='number'?limit:limit())-overhead-Buffer.byteLength(JSON.stringify(row(body.length,'')))-2
      if (space<4096) throw new ReviewFailure('review-budget','验收固定证据超出分段预算')
      const end=nextEnd(body,start,space)
      if (body.length && end<=covered) throw Error('验收片段无法前进')
      const frame={...common,history:[...base.history,row(end,body.slice(start,end))]}
      const parsed=verdict.safeParse(await ask(frame))
      if (!parsed.success || parsed.data.id!==id) throw new ReviewFailure('review-section','验收片段回执不全或错位')
      const result=parsed.data
      if (result.state!=='pass') unresolved++
      findings.push({start,end,state:result.state,finding:result.finding})
      covered=end
      sections++
    } while (covered<body.length)
    files.push({file,sha256:hash(body),length:body.length,findings})
  }
  const observation=JSON.stringify({sections,unresolved,files})
  if (!sections || Buffer.byteLength(observation)>384*1024)
    throw new ReviewFailure('review-budget','验收汇总为空或超出预算')
  return {sections,unresolved,observation}
}
