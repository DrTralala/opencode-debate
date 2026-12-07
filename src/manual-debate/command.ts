import { tool, type Hooks, type PluginInput, type ToolContext } from '@opencode-ai/plugin'
import { createManualAdmission, replaceParts, type ManualCommandRequest } from '../debate.ts'
import type { DebateRegistry } from '../participants.ts'
import type { Owner } from '../auto-debate/types.ts'

export const START_MANUAL = 'start_manual_debate'
const START_MANUAL_GUIDANCE = 'Call start_manual_debate with no arguments for this explicit /debate command. Report the returned receipt and preview path, then finish this turn without waiting for participants.'

export function createManualCommandHooks(input:PluginInput, registry:DebateRegistry, ports:{
  beforeCommand?(sessionID:string):void
  start(owner:Owner, messageID:string, request:ManualCommandRequest, context:ToolContext):Promise<string>
}):Hooks {
  const admission=createManualAdmission(registry)
  return {
    'command.execute.before':async(command,output)=>{
      if(command.command!=='debate')return
      const text=admission.prepare(command.sessionID,command.arguments)
      if(text.startsWith('Manual debate command '))ports.beforeCommand?.(command.sessionID)
      replaceParts(output,text)
    },
    'chat.message':async({sessionID},output)=>{
      const msg=output.message
      if (msg.role!=='user' || msg.sessionID!==sessionID) return
      for(const part of output.parts){
        if(part.type!=='text')continue
        const request=admission.bind(sessionID,msg.id,part.text)
        if(!request)continue
        part.text=request.topic
        delete part.synthetic
        msg.system=msg.system?`${msg.system}\n${START_MANUAL_GUIDANCE}`:START_MANUAL_GUIDANCE
        break
      }
    },
    tool:{[START_MANUAL]:tool({description:'Accept the current explicit /debate command only. Cannot start debates from ordinary prompts.',args:{},
      async execute(_args,context){
        const {sessionID,messageID,agent,directory}=context
        const message=await input.client.session.message({path:{id:sessionID,messageID},query:{directory}})
        const info=message.data?.info
        if(message.error || !info || info.role!=='assistant' || info.sessionID!==sessionID || info.id!==messageID || !('agent' in info) || info.agent!==agent) throw new Error('Cannot verify manual command caller')
        const request=admission.take(sessionID,info.parentID)
        await context.ask({permission:START_MANUAL,patterns:request.participants.map(p=>p.agent),always:[],metadata:{set:request.set,rounds:request.limit}})
        context.abort.throwIfAborted()
        return ports.start({sessionID,agent,directory},info.parentID,request,context)
      }})},
    event:async({event})=>{if(event.type==='session.deleted')admission.forget(event.properties.info.id)},
  }
}
