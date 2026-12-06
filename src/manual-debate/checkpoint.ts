import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import type { PluginInput } from '@opencode-ai/plugin'
import type { Owner } from '../auto-debate/types.ts'

type ToolCall = {sessionID:string; tool:string; callID:string}
export type ContinuationQuestion = {header:string; question:string; options:readonly {label:string; description:string}[]}
type Guard = {question?:ContinuationQuestion; callID?:string}

/** Isolate a coordinator turn, not the session's agent or permission list.
 * In particular a rejected/lost prompt is never authority to retry it. */
export function createMainAgentCheckpoints(input:PluginInput, parentIdle:(owner:Owner)=>Promise<boolean>) {
  const restricted=new Map<string,Map<string,Guard>>()
  const inspected=new Set<string>()
  // Recognising the namespace can only *restrict* a tool. It never grants
  // question authority; that requires the matching live one-shot guard.
  const checkpointPrefix='msg_deba7ec0'
  const queues=new Map<string,Promise<void>>()
  async function run(owner:Owner, text:string, signal:AbortSignal, question?:ContinuationQuestion) {
    const sid=owner.sessionID
    const previous=queues.get(sid) ?? Promise.resolve()
    const next=Promise.withResolvers<void>(); queues.set(sid,next.promise)
    try {
      await previous; signal.throwIfAborted()
      while(!await parentIdle(owner)) await delay(125,undefined,{signal})
      signal.throwIfAborted()
      const messageID=`${checkpointPrefix}${randomUUID().replaceAll('-','')}`
      const ids=restricted.get(sid) ?? new Map<string,Guard>(); const guard:Guard={question}; ids.set(messageID,guard); restricted.set(sid,ids)
      // Matching the live owner is part of parentIdle's contract. Omit model
      // overrides; the native host retains the current session selection.
      const response=await input.client.session.prompt({path:{id:sid},query:{directory:owner.directory},body:{agent:owner.agent,messageID,parts:[{type:'text',text}]}})
      signal.throwIfAborted()
      const reply=response.data, info=reply?.info
      if(response.error || !reply || !info || info.role!=='assistant' || info.sessionID!==sid || info.parentID!==messageID || !info.time.completed || info.error || info.finish==='tool-calls') throw new Error('Unconfirmed main-agent checkpoint result; not replayed')
      if(question){
        const history=await input.client.session.messages({path:{id:sid},query:{directory:owner.directory}})
        const answers=history.data?.flatMap(({info,parts})=>info.role==='assistant' && info.sessionID===sid && info.parentID===messageID ? parts.flatMap(p=>
          p.type==='tool' && p.tool==='question' && p.messageID===info.id && p.sessionID===sid && p.callID===guard.callID && p.state.status==='completed' && isDeepStrictEqual(p.state.input,{questions:[question]}) ? [p.state.metadata.answers] : []):[])
        if(history.error || !guard.callID || answers?.length!==1 || !Array.isArray(answers[0]) || answers[0].length!==1 || !Array.isArray(answers[0][0]) || answers[0][0].length!==1 || typeof answers[0][0][0]!=='string') throw new Error('No verified native continuation answer')
        ids.delete(messageID); if(!ids.size)restricted.delete(sid)
        return answers[0][0][0] as string
      }
      const answer=reply.parts.filter(p=>p.type==='text' && p.messageID===info.id && p.sessionID===sid).map(p=>p.type==='text'?p.text:'').join('\n')
      if(!answer.trim())throw new Error('Empty main-agent checkpoint result')
      ids.delete(messageID); if(!ids.size)restricted.delete(sid)
      return answer
    } finally {next.resolve(); if(queues.get(sid)===next.promise)queues.delete(sid)}
  }
  async function before(call:ToolCall,args?:unknown) {
    let ids=restricted.get(call.sessionID)
    if(!ids?.size && inspected.has(call.sessionID))return
    const result=await input.client.session.messages({path:{id:call.sessionID},query:{directory:input.directory}})
    if(result.error || !Array.isArray(result.data))throw new Error('Cannot verify coordinator tool provenance')
    if(!inspected.has(call.sessionID)){
      ids=restricted.get(call.sessionID) ?? new Map<string,Guard>()
      for(const {info} of result.data){
        if(info.role!=='user'||info.sessionID!==call.sessionID||!info.id.startsWith(checkpointPrefix)||ids.has(info.id))continue
        ids.set(info.id,{}) // recovered checkpoint: deny all, including questions
      }
      if(ids.size)restricted.set(call.sessionID,ids)
      inspected.add(call.sessionID)
    }
    if(!ids?.size)return
    const parents=result.data.flatMap(({info,parts})=>info.role==='assistant' && info.sessionID===call.sessionID ? parts.filter(p=>p.type==='tool' && p.tool===call.tool && p.callID===call.callID && p.messageID===info.id && p.sessionID===info.sessionID).map(()=>info.parentID):[])
    if(parents.length!==1)throw new Error('Cannot verify coordinator tool provenance')
    const guard=ids.get(parents[0]); if(!guard)return
    if(call.tool==='question' && guard.question && !guard.callID && isDeepStrictEqual(args,{questions:[guard.question]})){guard.callID=call.callID;return}
    throw new Error('Tools are restricted during this manual debate checkpoint')
  }
  return {turn:(owner:Owner,text:string,signal:AbortSignal)=>run(owner,text,signal),before,
    ask:(owner:Owner,q:ContinuationQuestion,signal:AbortSignal)=>run(owner,`Ask this exact native question once. Do not answer on the user's behalf.\n${JSON.stringify({questions:[q]})}`,signal,q)}
}
