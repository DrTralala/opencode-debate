import test from 'node:test'
import assert from 'node:assert/strict'
import {checkpointClient} from './fixtures/checkpoint-client.ts'
import {createMainAgentCheckpoints} from '../src/manual-debate/checkpoint.ts'

test('synthesis waits for idle, uses the same parent and changes neither agent nor permissions',async()=>{
  const f=checkpointClient(); f.statuses[f.owner.sessionID]={type:'busy'}
  const observed=Promise.withResolvers<void>(), idle=Promise.withResolvers<void>()
  const checkpoints=createMainAgentCheckpoints(f.input,async()=>{observed.resolve(); await idle.promise; return true})
  const result=checkpoints.turn(f.owner,'synthesis from evidence',new AbortController().signal)
  await observed.promise; assert.equal(f.modelCalls(),0)
  idle.resolve(); assert.equal(await result,'final answer')
  const [call]=f.calls.filter(c=>c.method==='prompt'); assert.equal(call.id,f.owner.sessionID)
  assert.equal(call.body?.agent,f.owner.agent); assert.equal(Object.hasOwn(call.body!,'tools'),false)
  assert.deepEqual(f.sessions.get(f.owner.sessionID)?.permission,[])
})

test('only the checkpoint tool call is denied, even during a concurrent unrelated turn',async()=>{
  const f=checkpointClient(), started=Promise.withResolvers<string>(), release=Promise.withResolvers<void>()
  const original=f.session.prompt
  f.session.prompt=async req=>{started.resolve(String(req.body.messageID));await release.promise;return original(req)}
  const c=createMainAgentCheckpoints(f.input,async()=>true)
  const result=c.turn(f.owner,'return synthesis',new AbortController().signal)
  const parent=await started.promise
  const msg=(parentID:string,id:string)=>({info:{role:'assistant',sessionID:f.owner.sessionID,id,parentID},parts:[{type:'tool',sessionID:f.owner.sessionID,messageID:id,callID:id,tool:'read'}]})
  f.histories.set(f.owner.sessionID,[msg(parent,'checkpoint-tool'),msg('other-user','ordinary-tool')])
  const check=(callID:string)=>c.before({sessionID:f.owner.sessionID,tool:'read',callID})
  try{await assert.rejects(check('checkpoint-tool'),/restricted/);await check('ordinary-tool'); await assert.rejects(check('unknown'),/verify/)}
  finally{release.resolve();await result}
})

test('extension reads the user answer from the one authorised native question, not the assistant text',async()=>{
  const f=checkpointClient(), c=createMainAgentCheckpoints(f.input,async()=>true), question={header:'Rounds',question:'How many?',options:[{label:'1',description:'One'}]}
  const orig=f.session.prompt
  f.session.prompt=async req=>{
    const {id:sid}=req.path, id='assistant-question',callID='native-question',parentID=req.body.messageID
    const part={type:'tool',sessionID:sid,messageID:id,callID,tool:'question',state:{status:'running',input:{questions:[question]}}}
    f.histories.set(sid,[{info:{role:'assistant',sessionID:sid,id,parentID},parts:[part]}])
    await assert.rejects(c.before({sessionID:sid,tool:'question',callID},{questions:[]}),/restricted/)
    await c.before({sessionID:sid,tool:'question',callID},{questions:[question]})
    await assert.rejects(c.before({sessionID:sid,tool:'question',callID},{questions:[question]}),/restricted/)
    Object.assign(part.state,{status:'completed',metadata:{answers:[['Stop and synthesise now']]}})
    return orig(req) // fixture assistant says "final answer", not the user's selection
  }
  assert.equal(await c.ask(f.owner,question,new AbortController().signal),'Stop and synthesise now')
})

test('fresh checkpoint guard refuses tools from an abandoned native checkpoint, not unrelated turns',async()=>{
  const f=checkpointClient(),first=createMainAgentCheckpoints(f.input,async()=>true)
  const started=Promise.withResolvers<string>(),release=Promise.withResolvers<void>(),orig=f.session.prompt
  f.session.prompt=async req=>{started.resolve(String(req.body.messageID));await release.promise;return orig(req)}
  const pending=first.turn(f.owner,'write synthesis',new AbortController().signal),parentID=await started.promise
  const sid=f.owner.sessionID
  f.histories.set(sid,[{info:{role:'user',id:parentID,sessionID:sid},parts:[]},...[[parentID,'previous'],['ordinary','current']].map(([parentID,id])=>({info:{role:'assistant',id,parentID,sessionID:sid},parts:[{type:'tool',tool:'read',messageID:id,sessionID:sid,callID:id}]}))])
  const fresh=createMainAgentCheckpoints(f.input,async()=>true)
  try{await assert.rejects(fresh.before({tool:'read',sessionID:sid,callID:'previous'}),/restricted/);await fresh.before({tool:'read',sessionID:sid,callID:'current'})}
  finally{release.resolve();await pending}
})
