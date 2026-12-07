import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from '../index.ts'
import {DEBATE_REGISTRY} from '../src/participants.ts'
import {checkpointClient} from './fixtures/checkpoint-client.ts'
import {startRules} from '../src/manual-debate/permissions.ts'
import {coordinateManual} from '../src/manual-debate/plugin.ts'

test('installed plugin binds the command to the current main agent and preserves configured task restrictions',async()=>{
  const f=checkpointClient(), hooks=await createServer(()=>DEBATE_REGISTRY)(f.input)
  const names=DEBATE_REGISTRY.sets[DEBATE_REGISTRY.defaultSet]
  const config:any={permission:{task:{[names[0]]:'deny'}},agent:{build:{mode:'primary',permission:{task:{[names[1]]:'ask'}}}}}
  await hooks.config!(config)
  assert.equal(config.command.debate.agent,undefined)
  assert.ok(hooks.tool?.start_manual_debate);assert.ok(hooks['chat.message'])
  assert.equal(config.agent.build.permission.start_manual_debate[names[0]],'deny')
  assert.equal(config.agent.build.permission.start_manual_debate[names[1]],'ask')
  const out:any={parts:[{id:'native-part',type:'text',text:'some topic'}]}
  await hooks['command.execute.before']!({sessionID:f.owner.sessionID,command:'debate',arguments:'some topic'},out)
  out.message={sessionID:f.owner.sessionID,id:'command',role:'user',system:'Existing message instruction'}
  await hooks['chat.message']!({sessionID:f.owner.sessionID},out)
  assert.deepEqual(out.parts.filter((p:any)=>!('synthetic' in p && p.synthetic)).map((p:any)=>p.text),['some topic'])
  assert.equal(out.parts[0].id,'native-part');assert.equal(out.parts[0].synthetic,undefined)
  assert.equal(out.message.system,'Existing message instruction\nCall start_manual_debate with no arguments for this explicit /debate command. Report the returned receipt and preview path, then finish this turn without waiting for participants.')
  await hooks.dispose?.()
})

test('partial permission allowlists do not implicitly allow an unmatched participant',()=>{
  assert.deepEqual(startRules(['one','two'],{task:{one:'allow'}}),{'*':'deny',one:'allow',two:'ask'})
  assert.deepEqual(startRules(['one','two'],{start_manual_debate:{one:'deny'}}),{'*':'deny',one:'deny',two:'ask'})
})

test('the verified question answer, not the recommendation, sets the extension count',async()=>{
  const owner=checkpointClient().owner
  const cp={kind:'ask' as const,id:'c',jobID:'j',owner,topic:'topic',rounds:[],limit:2,extensions:[]}
  for(const [answer,result] of [['1 more round','1'],['3 more rounds (Recommended)','3'],['Stop and synthesise now','0'],['7','7'],['probably five','0']]){
    assert.equal(await coordinateManual(cp,new AbortController().signal,{
      turn:async()=>JSON.stringify({action:'ask',recommended:3,rationale:'Another exchange could resolve the outstanding question.'}),
      ask:async(_,q)=>{assert.deepEqual(q.options.map(o=>o.label),['1 more round','3 more rounds (Recommended)','Stop and synthesise now']);return answer}
    }),result)
  }
})
