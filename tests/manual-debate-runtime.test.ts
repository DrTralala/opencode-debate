import assert from 'node:assert/strict'
import test from 'node:test'
import { checkpointClient } from './fixtures/checkpoint-client.ts'
import { createManualPanel } from '../src/auto-debate/opencode.ts'
import { createRuntime } from '../src/auto-debate/opencode.ts'
import {RetryableParticipantFailure,runManualRounds} from '../src/manual-debate/manager.ts'

const participant = {agent:'debate-a',model:'fake/fake-model',description:'Neutral participant'}

test('manual child reuses one verified identity without reserving any automatic discussion', async () => {
  const f = checkpointClient(); const panel = createManualPanel(f.input)
  const child = await panel.createParticipant(f.owner, participant, await panel.restrictions(f.owner))
  assert.equal(await panel.prompt(child,'first'),'final answer'); assert.equal(await panel.prompt(child,'second'),'final answer')
  assert.equal(await createRuntime(f.input,{storage:'native'}).load(f.owner),undefined)
  const native = f.sessions.get(child.sessionID)!
  native.parentID = 'other-root'
  await assert.rejects(panel.prompt(child,'should not be sent'),/ownership|identity/)
  await assert.rejects(panel.abort(child),/ownership|identity/)
  assert.equal(f.modelCalls(),2); assert.equal(f.calls.filter(c=>c.method==='abort').length,0)
})

test('manual runner retries a correlated terminal provider failure once on the same child, not a lost dispatch',async()=>{
  const f=checkpointClient(), panel=createManualPanel(f.input)
  const members=await Promise.all(['a','b','c'].map(agent=>panel.createParticipant(f.owner,{...participant,agent},[])))
  const native=f.session.prompt.bind(f.session),calls:string[]=[]
  f.session.prompt=async req=>{
    const result=await native(req),history=f.histories.get(req.path.id)!,last=history.at(-1)! as any
    if(req.path.id===members[0].sessionID&&!calls.includes(req.path.id)){last.info.error={name:'APIError',data:{isRetryable:true,statusCode:503}};last.parts=[]}
    else last.parts[0].text='{"turn":"complete"}'
    calls.push(req.path.id);return {...result,data:structuredClone(last)}
  }
  const boundary=await runManualRounds({topic:'test',token:'t',limit:1,mode:'ask'},[],{prompt:(slot,_,text)=>panel.prompt(members[slot-1],text),persistTurn:async()=>{},persistRound:async()=>{},diagnostic:async()=>{},repairSyntax:async()=>assert.fail(),offerPreview:()=>{}},new AbortController().signal)
  assert.equal(boundary,'synthesise');assert.equal(calls.filter(c=>c===members[0].sessionID).length,2)
  f.session.prompt=async()=>{throw new Error('connection lost')}
  await assert.rejects(panel.prompt(members[1],'uncertain'),e=>e instanceof Error && !(e instanceof RetryableParticipantFailure))
})

test('manual dispatch rejects changed child permission or changed owner restrictions', async () => {
  const f = checkpointClient(); const panel = createManualPanel(f.input)
  const child = await panel.createParticipant(f.owner, participant, [])
  const native = f.sessions.get(child.sessionID)!; const original = native.permission
  native.permission = [{permission:'*',pattern:'*',action:'allow'}]
  await assert.rejects(panel.prompt(child,'no'),/permission/)
  native.permission = original; f.sessions.get(f.owner.sessionID)!.permission = [{permission:'read',pattern:'*',action:'deny'}]
  await assert.rejects(panel.prompt(child,'no'),/restriction/); assert.equal(f.modelCalls(),0)
})
