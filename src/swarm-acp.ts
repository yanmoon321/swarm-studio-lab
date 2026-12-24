import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { withAcp } from './models.js'
import { stopTree } from './runtime.js'
import { exchange, type Resource } from './swarm-exchange.js'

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
  const child=spawn(exe,args,{cwd,env,stdio:['pipe','pipe','ignore'],windowsHide:true,detached:process.platform!=='win32'})
  child.stdin.on('error',()=>{})
  const closed=once(child,'close').catch(()=>{})
  const sessions=new Set<string>()
  let active='', buffer='',valid=true
  let currentWindow:{used:number;size:number}|undefined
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
  try {
    if (!child.pid) throw denied()
    started(child.pid)
    const run=exchange(task,stop)
    return await withAcp(child,async(ctx,init,methods)=>{
      const attested=init.agentCapabilities?._meta?.[channel]===true
      return run.run(async frame=>{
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
          await select('model',task.model)
          await select('effort',task.effort)
          const tools=field(config,'tools')
          if(tools||!attested) await select('tools','none')
          if (!valid||field(config,'model')?.currentValue!==task.model||
              field(config,'effort')?.currentValue!==task.effort||
              (!attested && field(config,'tools')?.currentValue!=='none')) throw denied()
          stop.throwIfAborted()
          currentWindow=undefined
          active=sessionId
          buffer=''
          const result=await ctx.request(methods.agent.session.prompt,{
            sessionId,prompt:[{type:'text',text:JSON.stringify(frame)}],
          })
          if(!valid||!buffer||result.stopReason!=='end_turn') throw denied()
          const reported=result._meta?.[usage]
          if (reported!==undefined && (!reported||typeof reported!=='object'||Array.isArray(reported))) throw denied()
          const ratio=result._meta?.[weight]
          return {text:buffer,window:currentWindow,usage:reported as Record<string,number>|undefined,
            readWeight:typeof ratio==='number'?ratio:undefined}
        } finally {
          active=''
          buffer=''
          if(init.agentCapabilities?.sessionCapabilities?.close && valid && !stop.aborted)
            await ctx.request(methods.agent.session.close,{sessionId})
        }
      })
    },{
      denied:refuse,
      update({sessionId,update}) {
        switch(update.sessionUpdate) {
          case 'agent_message_chunk':
            if(!active || sessionId!==active || update.content.type!=='text') return refuse()
            buffer+=update.content.text
            if(Buffer.byteLength(buffer)>1024*1024)refuse()
            break
          case 'usage_update':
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
  } catch {
    stop.throwIfAborted()
    throw Error('ACP 受限执行失败，请确认代理支持无内建工具、独立会话及指定模型和档位')
  } finally {
    stop.removeEventListener('abort',kill)
    child.stdin.end()
    // Let a conforming peer shut down on EOF, without taskkill on every turn.
    if (!stopped) await Promise.race([closed,delay(200,undefined,{ref:false})])
    kill()
    await closed
    const current=fs.lstatSync(cwd,{throwIfNoEntry:false})
    if(current?.isDirectory() && !current.isSymbolicLink() && current.dev===dir.dev && current.ino===dir.ino &&
        fs.realpathSync.native(cwd)===cwd)
      fs.rmSync(cwd,{recursive:true,force:true,maxRetries:3})
  }
}
