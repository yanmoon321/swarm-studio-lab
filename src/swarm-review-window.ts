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
const group=z.strictObject({reviews:z.array(verdict).min(2).max(12)})
const groupSchema={anyOf:[schema,{type:'object',additionalProperties:false,required:['reviews'],
  properties:{reviews:{type:'array',minItems:2,maxItems:12,items:schema}}}]}
const guidance=' 本次仅独立检查历史末尾所有 read_changes 源码片段。保留原任务的需求、约束、实测和失败诊断作为依据。'+
  '不执行工具，不作全局裁决。单段返回 {"final":{"id":"末行编号","state":"pass|issue|uncertain","finding":"具体行为、跨段依赖或缺陷"}}。'+
  '多段返回 {"final":{"reviews":[每段一个上述对象]}}，顺序和编号必须一一对应，禁止合并结论。'+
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

// A group shares only the immutable evidence of this verifier and snapshot.
// Preserve order and avoid fragmenting a file that fits a fresh session.
export async function reviewSections(base:Frame, sources:Map<string,string>, limit:number|(()=>number),
  ask:(frame:Frame)=>Promise<unknown>) {
  const common={...base,prompt:base.prompt+'\n'+guidance,tools:[],schema:sources.size>1?groupSchema:schema}
  const overhead=frameBytes(common)
  type Finding={start:number;end:number;state:z.infer<typeof verdict>['state'];finding:string}
  const pending=Array.from(sources,([file,body])=>{
    if (/\p{Cs}/u.test(body)) throw Error('验收源码含无效字符')
    return {file,body,covered:0,findings:[] as Finding[]}
  })
  let sections=0,unresolved=0,requests=0,index=0
  while (index<pending.length) {
    const capacity=(typeof limit==='number'?limit:limit())-overhead
    const history=[...base.history]
    const expected:{id:string;start:number;end:number;findings:Finding[]}[]=[]
    let free=capacity
    while (index<pending.length && history.length<128 && expected.length<12) {
      const {file,body,covered,findings}=pending[index]
      const start=boundary(body,Math.max(0,covered-512))
      const id=randomBytes(12).toString('hex')
      const row=(end:number,text:string):Exchange=>({
        action:{tool:'read_changes',input:{}},
        observation:JSON.stringify({file,start,end,total:body.length})+'\n'+text+'\n'+id,
      })
      const fixed=Buffer.byteLength(JSON.stringify(row(body.length,'')))+(history.length?1:0)
      const space=free-fixed
      if (expected.length && (space<0 || (space<4096 && body.length-start>space))) break
      if (!expected.length && space<4096) throw new ReviewFailure('review-budget','验收固定证据超出分段预算')
      const end=nextEnd(body,start,space)
      if (expected.length && end<body.length &&
          (space<4096 || Buffer.byteLength(JSON.stringify(body.slice(start)))<=capacity-fixed)) break
      if (body.length && end<=covered) throw Error('验收片段无法前进')
      const item=row(end,body.slice(start,end))
      free-=Buffer.byteLength(JSON.stringify(item))+(history.length?1:0)
      history.push(item)
      expected.push({id,start,end,findings})
      pending[index].covered=end
      if (end<body.length) break
      index++
    }
    if (!expected.length) throw new ReviewFailure('review-budget','分段超出历史预算')
    const response=await ask({...common,history})
    requests++
    const results=expected.length===1?[verdict.safeParse(response).data]:group.safeParse(response).data?.reviews
    if (!results || results.length!==expected.length || expected.some((item,i)=>results[i]?.id!==item.id))
      throw new ReviewFailure('review-section','验收片段回执不全或错位')
    for (const [i,{start,end,findings}] of expected.entries()) {
      const result=results[i]!
      if (result.state!=='pass') unresolved++
      findings.push({start,end,state:result.state,finding:result.finding})
      sections++
    }
  }
  const files=pending.map(({file,body,findings})=>({file,sha256:hash(body),length:body.length,findings}))
  const observation=JSON.stringify({sections,unresolved,files})
  if (!sections || Buffer.byteLength(observation)>384*1024)
    throw new ReviewFailure('review-budget','验收汇总为空或超出预算')
  return {sections,requests,unresolved,observation}
}
