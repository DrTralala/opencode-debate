import assert from 'node:assert/strict'
import test from 'node:test'
import { checkpointClient } from './fixtures/checkpoint-client.ts'
import { DEBATE_REGISTRY } from '../src/participants.ts'
import { createManualCommandHooks } from '../src/manual-debate/command.ts'

test('only the assistant answering a bound native command can request its frozen panel',async()=>{
  const f=checkpointClient(), started:string[]=[]
  const hooks=createManualCommandHooks(f.input,DEBATE_REGISTRY,{start:async(_owner,message,request)=>{started.push(message); return request.topic}})
  const output={parts:[{type:'text',text:'topic'}]}; const sessionID=f.owner.sessionID
  await hooks['command.execute.before']!({command:'debate',sessionID,arguments:'test request'},output as never)
  await hooks['chat.message']!({sessionID},{...output,message:{id:'cmd',sessionID,agent:'build',role:'user'}} as never)
  const ask=async()=>{}; const context={...f.owner,messageID:'reply',ask,abort:new AbortController().signal}
  const call=()=>hooks.tool!.start_manual_debate.execute({},context as never)
  f.histories.set(sessionID,[{info:{id:'reply',role:'assistant',agent:'build',sessionID,parentID:'other'},parts:[]}])
  await assert.rejects(call(),/No pending/); assert.deepEqual(started,[])
  f.histories.set(sessionID,[{info:{id:'reply',role:'assistant',agent:'build',sessionID,parentID:'cmd'},parts:[]}])
  assert.equal(await call(),'test request'); await assert.rejects(call(),/No pending/)
  assert.deepEqual(started,['cmd'])
})
