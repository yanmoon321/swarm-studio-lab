import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { PromptRequest, SessionConfigOption } from '@agentclientprotocol/sdk'
import { openAcp } from './models.js'
import { stopTree } from './runtime.js'
import { exchange, type Resource } from './swarm-exchange.js'
import { frameDelta, frameSender, frameText } from './swarm-delta.js'
import { checkReviewInput, frameBytes, reviewBudget, ReviewFailure, reviewInput } from './swarm-review-window.js'

type Config = SessionConfigOption[]
const denied = () => Error('ACP 未确认工具隔离、会话、模型或推理档位')
const channel = 'swarm-studio/host-tools-only'
const usage = 'swarm-studio/token-usage'
const weight = 'swarm-studio/cache-read-weight'

function field(config:Config, name:'model'|'effort'|'tools') {
  const matches=config.filter(c=>name==='tools'?['tools','built_in_tools','builtin_tools'].includes(c.id):
      name==='model'?c.category==='model'||c.id==='model':
      c.category==='thought_level'||['effort','thinking_level','reasoning_effort'].includes(c.id))
  if(matches.length>1)throw denied()
  return matches[0]
}
function supports(c:SessionConfigOption|undefined,choice:string) {
  return c?.type==='select' && c.options.some(row=>'options' in row
    ?row.options.some(child=>child.value===choice):row.value===choice)
}

export async function runAcp(command:string[], task:Resource, stop:AbortSignal, started:(pid:number)=>void) {
  stop.throwIfAborted()
  const [exe,...args]=command
  if (!exe||!path.isAbsolute(exe)) throw denied()
  // Installed ACP executors are trusted like app-server. Never run their
  // native project tools. A statement in the prompt is not a security policy.
  const cwd=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'swarm-acp-')))
  const dir=fs.lstatSync(cwd)
  const env: NodeJS.ProcessEnv={NO_COLOR:'1'}
  for (const [key,value] of Object.entries(process.env)) {
    if (/^(?:path|home|userprofile|homedrive|homepath|systemroot|windir|pathext|appdata|localappdata|comspec|tmp|temp|tmpdir|lang|lc_all|xdg_config_home|xdg_data_home)$/i.test(key))
      env[key]=value
  }
  const sessions=new Set<string>()
  let active='', buffer='',valid=true
  let currentWindow:{used:number;size:number}|undefined
  let bounded=task.reviewFrameBytes!==undefined
  let phase='spawn', step=0
  type Peer = Awaited<ReturnType<typeof openAcp>>
  function launch() {
    stop.throwIfAborted()
    phase='spawn'
    const child=spawn(exe,args,{cwd,env,stdio:['pipe','pipe','ignore'],windowsHide:true,detached:process.platform!=='win32'})
    child.stdin.on('error',()=>{})
    const closed=once(child,'close').catch(()=>{})
    let stopped=false
    const kill=()=>{
      if (!stopped && child.pid && child.exitCode===null && child.signalCode===null) {
        stopped=true
        stopTree(child.pid)
        if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL')
      }
    }
    const refuse=()=>{valid=false;kill()}
    stop.addEventListener('abort',kill,{once:true})
    let peer:Peer|undefined
    return {
      async start() {
        if (!child.pid) throw denied()
        started(child.pid)
        phase='initialize'
        peer=await openAcp(child,{
          denied:refuse,
          update({sessionId,update}) {
            switch(update.sessionUpdate) {
              case 'agent_message_chunk':
                if(!active || sessionId!==active || update.content.type!=='text') return refuse()
                buffer+=update.content.text
                if(Buffer.byteLength(buffer)>1024*1024)refuse()
                break
              case 'usage_update':
                if (bounded && (!active || sessionId!==active || !Number.isSafeInteger(update.used) ||
                    !Number.isSafeInteger(update.size) || update.used<0 || update.used>=update.size)) return refuse()
                if(active && sessionId===active)currentWindow={used:update.used,size:update.size}
                break
              case 'agent_thought_chunk': case 'available_commands_update':
              case 'session_info_update': case 'user_message_chunk': case 'notice':
                break
              case 'config_option_update': case 'current_mode_update':
                if(active)refuse()
                break
              default:refuse()
            }
          },
        })
        return peer
      },
      get status() {
        if (child.signalCode!==null) return 'signal'
        return child.exitCode===null ? 'open' : 'exit-'+child.exitCode
      },
      get exited() { return child.exitCode!==null || child.signalCode!==null || !!peer?.connection.signal.aborted },
      async cleanExit() {
        if (child.exitCode===null) await Promise.race([closed,delay(200,undefined,{ref:false})])
        return valid && !stopped && child.exitCode===0 && !child.signalCode
      },
      async close() {
        stop.removeEventListener('abort',kill)
        peer?.connection.close()
        child.stdin.end()
        if (!stopped) await Promise.race([closed,delay(200,undefined,{ref:false})])
        kill()
        await closed
      },
    }
  }
  let processPeer:ReturnType<typeof launch>|undefined
  let acknowledged=false
  let sender: ReturnType<typeof frameSender> | undefined
  const fullText=frameText()
  let deltaFrames=0, deltaTextBytesSaved=0
  try {
    processPeer=launch()
    let peer=await processPeer.start()
    const meta=peer.init.agentCapabilities?._meta
    const automatic=!!task.batchReview && meta?.[reviewInput]===true
    bounded ||= automatic
    const budget=bounded?reviewBudget(task.model,task.effort,task.reviewFrameBytes):undefined
    if (budget) {
      phase='review-capacity'
      budget.connect(meta)
      task.guardReview?.()
    }
    const run=exchange(task,stop,budget?.limit)
    const output=await run.run(async frame=>{
      // Never retry a request. Only a new frame following an acknowledged
      // close and a clean exit can start a fresh, fully attested peer.
      step++
      phase='between-sessions'
      if (!valid || !processPeer) throw denied()
      if (processPeer.exited) {
        if (!acknowledged || !await processPeer.cleanExit()) throw denied()
        await processPeer.close()
        stop.throwIfAborted()
        const current=fs.lstatSync(cwd)
        if (!current.isDirectory() || current.ino!==dir.ino || current.dev!==dir.dev ||
            fs.realpathSync.native(cwd)!==cwd || fs.readdirSync(cwd).length) throw denied()
        processPeer=launch()
        peer=await processPeer.start()
        sender=undefined
        phase='review-capacity'
        budget?.connect(peer.init.agentCapabilities?._meta)
        if (budget && frameBytes(frame)>budget.limit()) throw new ReviewFailure('review-budget','重连后的验收容量不足')
      }
      acknowledged=false
      const {connection:{agent:ctx},init,methods}=peer
      if (bounded && init.agentCapabilities?._meta?.[reviewInput]!==true) {
        phase='review-input-unsupported'
        throw denied()
      }
      const attested=init.agentCapabilities?._meta?.[channel]===true
      phase='session'
      const entry=await ctx.request(methods.agent.session.new,{cwd,mcpServers:[],_meta:{[channel]:true}})
      const sessionId=entry.sessionId
      if (!sessionId||sessions.has(sessionId)) throw denied()
      sessions.add(sessionId)
      let config=entry.configOptions??[]
      const select=async(name:'model'|'effort'|'tools',value:string)=>{
        const c=field(config,name)
        if (!c || !supports(c,value)) throw denied()
        if(c.currentValue!==value) {
          const response=await ctx.request(methods.agent.session.setConfigOption,{sessionId,configId:c.id,value})
          config=response.configOptions
          if(field(config,name)?.currentValue!==value)throw denied()
        }
      }
      try {
        phase='configuration'
        await select('model',task.model)
        await select('effort',task.effort)
        const tools=field(config,'tools')
        if(tools||!attested) await select('tools','none')
        // Each set_config_option replaces the whole advertised menu. A
        // later switch can remove a choice but leave its old value behind.
        const confirmed=(name:'model'|'effort'|'tools',value:string)=>{
          const c=field(config,name)
          return c?.currentValue===value && supports(c,value)
        }
        if (!valid || !confirmed('model',task.model) || !confirmed('effort',task.effort) ||
            ((tools || !attested) && !confirmed('tools','none'))) throw denied()
        stop.throwIfAborted()
        currentWindow=undefined
        active=sessionId
        buffer=''
        phase='prompt'
        const caps=init.agentCapabilities
        // A section has a different schema and tool set. Never base a
        // history-only delta on a frame from the other stream.
        const section=bounded && frame.tools.length===0
        if (section) sender=undefined
        const encoded=!section && caps?.sessionCapabilities?.close && caps._meta?.[frameDelta]===true
          ? (sender ??= frameSender())(frame,entry._meta?.[frameDelta]) : undefined
        const params:PromptRequest={
          sessionId,...(encoded?.body ?? {prompt:[{type:'text' as const,text:fullText(frame)}]}),
        }
        if (bounded) params._meta={...params._meta,[reviewInput]:true}
        const result=await ctx.request(methods.agent.session.prompt,params)
        if(!valid||!buffer||result.stopReason!=='end_turn') throw denied()
        if (bounded) {
          phase='review-input'
          budget!.update(checkReviewInput(frame,result._meta))
        }
        if (encoded?.target) {
          if (result._meta?.[frameDelta]!==encoded.target) throw denied()
          deltaFrames++
          deltaTextBytesSaved+=encoded.saved
        }
        const reported=result._meta?.[usage]
        if (reported!==undefined && (!reported||typeof reported!=='object'||Array.isArray(reported))) throw denied()
        const ratio=result._meta?.[weight]
        const answer={text:buffer,window:currentWindow,usage:reported as Record<string,number>|undefined,
          readWeight:typeof ratio==='number'?ratio:undefined}

        active=''
        if(init.agentCapabilities?.sessionCapabilities?.close) {
          phase='close'
          await ctx.request(methods.agent.session.close,{sessionId})
          acknowledged=true
        }
        if (!valid) throw denied()
        phase='host'
        return answer
      } finally {
        active=''
        buffer=''
      }
    })
    return { ...output, metrics:{...output.metrics, deltaFrames, deltaTextBytesSaved,
      ...(budget?{confirmedReview:true,reviewBytes:budget.known?budget.limit():undefined}:{})} }
  } catch (error) {
    stop.throwIfAborted()
    if (bounded && error instanceof ReviewFailure) phase=error.phase
    // Labels are local constants. Never expose SDK messages, stderr or args.
    const role=/^(?:author[1-6]?|verifier|coordinator)$/.test(task.role)?task.role:'member'
    throw Error('ACP 受限执行失败 · '+role+' · '+phase+' · step '+step+' · '+(processPeer?.status ?? 'spawn'))
  } finally {
    await processPeer?.close()
    const current=fs.lstatSync(cwd,{throwIfNoEntry:false})
    if(current?.isDirectory() && !current.isSymbolicLink() && current.dev===dir.dev && current.ino===dir.ino &&
        fs.realpathSync.native(cwd)===cwd)
      fs.rmSync(cwd,{recursive:true,force:true,maxRetries:3})
  }
}
