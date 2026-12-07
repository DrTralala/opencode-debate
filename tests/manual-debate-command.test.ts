import assert from 'node:assert/strict'
import test from 'node:test'
import { checkpointClient } from './fixtures/checkpoint-client.ts'
import { DEBATE_REGISTRY } from '../src/participants.ts'
import { createManualCommandHooks } from '../src/manual-debate/command.ts'

test('only the assistant answering a bound native command can request its frozen panel',async()=>{
  const f=checkpointClient(), started:string[]=[]
  const hooks=createManualCommandHooks(f.input,DEBATE_REGISTRY,{start:async(_owner,message,request)=>{started.push(message); return request.topic}})
  const output:{parts:{type:string;id:string;text:string;synthetic?:boolean}[]}={parts:[{type:'text',id:'native-part',text:'test request'}]}; const sessionID=f.owner.sessionID
  await hooks['command.execute.before']!({command:'debate',sessionID,arguments:'--rounds 2 test request'},output as never)
  const message={id:'cmd',sessionID,agent:'build',role:'user',system:'Existing message instruction'}
  await hooks['chat.message']!({sessionID},{...output,message} as never)
  assert.deepEqual(output.parts.filter(p=>!('synthetic' in p && p.synthetic)).map(p=>p.text),['test request'])
  assert.equal(output.parts[0]?.id,'native-part')
  assert.equal(output.parts[0]?.synthetic,undefined)
  assert.equal(message.system,'Existing message instruction\nCall start_manual_debate with no arguments for this explicit /debate command. Report the returned receipt and preview path, then finish this turn without waiting for participants.')
  const ask=async()=>{}; const context={...f.owner,messageID:'reply',ask,abort:new AbortController().signal}
  const call=(messageID='reply')=>hooks.tool!.start_manual_debate.execute({},{...context,messageID} as never)
  const ordinary={parts:[{type:'text',text:'test request'}],message:{id:'ordinary',sessionID,agent:'build',role:'user'}}
  await hooks['chat.message']!({sessionID},ordinary as never)
  f.histories.set(sessionID,[{info:{id:'ordinary-reply',role:'assistant',agent:'build',sessionID,parentID:'ordinary'},parts:[]}])
  await assert.rejects(()=>call('ordinary-reply'),/No pending/); assert.deepEqual(started,[])
  f.histories.set(sessionID,[{info:{id:'reply',role:'assistant',agent:'build',sessionID,parentID:'other'},parts:[]}])
  await assert.rejects(call(),/No pending/); assert.deepEqual(started,[])
  f.histories.set(sessionID,[{info:{id:'reply',role:'assistant',agent:'build',sessionID,parentID:'cmd'},parts:[]}])
  assert.equal(await call(),'test request'); await assert.rejects(call(),/No pending/)
  assert.deepEqual(started,['cmd'])
})
