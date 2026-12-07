import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkpointClient } from './fixtures/checkpoint-client.ts'
import { createManualPanel } from '../src/auto-debate/opencode.ts'
import * as jobs from '../src/manual-debate/job.ts'

const req = {topic:'Choosing an option', token:'jobtest', limit:2, set:'test', mode:'ask' as const,
  participants:['one','two','three'].map(agent=>({agent,model:'fake/fake-model',description:'Test participant'}))}

test('a durable receipt precedes completion; the same command never dispatches or publishes twice', async t => {
  const root = await mkdtemp(join(tmpdir(),'debate-job-')); t.after(()=>rm(root,{recursive:true,force:true}))
  const fixture = checkpointClient(); const native = createManualPanel(fixture.input)
  const release = Promise.withResolvers<void>(), ids = new Set<string>(); let prompts = 0, syntheses = 0
  const options: jobs.JobOptions = {root, project:'test-project', owner:fixture.owner, messageID:'command', request:req,
    panel:{...native, prompt:async member=>{const n=++prompts; ids.add(member.sessionID); await release.promise
      return JSON.stringify(n<=3 ? {turn:`response ${n}`} : {turn:'final',consensus_reached:true,recommend_stopping:true})}},
    coordinate:async checkpoint=>{assert.equal(checkpoint.kind,'synthesise'); syntheses++; return 'Agreed on the option.'},
    publish:(md,slug)=>{assert.match(md,/Agreed on the option\./); assert.equal(slug,'choosing-an-option'); return {markdownPath:'example.md',htmlPath:'example.html'}}}
  const job = await jobs.startManualJob(options)
  const duplicate = await jobs.startManualJob(options)
  assert.equal(duplicate.receipt.id,job.receipt.id); assert.equal(duplicate.created,false)
  release.resolve(); assert.ok(job.created)
  const result = await job.done
  assert.deepEqual(result,{status:'published',synthesis:'Agreed on the option.',markdownPath:'example.md',htmlPath:'example.html'})
  assert.equal(prompts,6); assert.equal(syntheses,1); assert.equal(ids.size,3)
  const restored = await jobs.startManualJob(options); assert.ok(!restored.created)
  assert.deepEqual(restored.outcome,result)
  assert.deepEqual(await job.cancel('late parent teardown'),result)
  assert.equal(fixture.calls.filter(c=>c.method==='abort').length,0)
  assert.match(await readFile(job.receipt.previewPath.replace(/preview\.html$/,'000000000000.json'),'utf8'),/accepted/)
})

test('later-round send notification follows its durable dispatch intent and precedes the answer', async t => {
  const root = await mkdtemp(join(tmpdir(),'debate-job-dispatch-')); t.after(()=>rm(root,{recursive:true,force:true}))
  const fixture = checkpointClient(), native = createManualPanel(fixture.input)
  const entered = [1,2,3].map(()=>Promise.withResolvers<void>())
  const answers = [1,2,3].map(()=>Promise.withResolvers<string>())
  const observations = new Map<number,{notified:boolean;intentBeforeSend:boolean}>()
  let job!:Awaited<ReturnType<typeof jobs.startManualJob>>
  const panel = {...native,prompt:async(member:Parameters<typeof native.prompt>[0],text:string,onDispatched?:()=>void)=>{
    const slot=req.participants.findIndex(p=>p.agent===member.participant.agent)+1
    const round=Number(/Round (\d+) of/.exec(text)?.[1])
    if(round===1)return JSON.stringify({turn:`prior-${slot}`})
    const directory=dirname(job.receipt.previewPath)
    const records=await Promise.all((await readdir(directory)).filter(name=>name.endsWith('.json')).map(async name=>
      JSON.parse(await readFile(join(directory,name),'utf8'))))
    const intentBeforeSend=records.some(entry=>entry.kind==='dispatch-intent'&&entry.slot===slot&&entry.round===2)
    const notified=typeof onDispatched==='function'
    if(onDispatched)onDispatched()
    observations.set(slot,{notified,intentBeforeSend})
    entered[slot-1]!.resolve()
    return answers[slot-1]!.promise
  }}
  job=await jobs.startManualJob({root,project:'test-project',owner:fixture.owner,messageID:'dispatch',request:req,panel,
    coordinate:async checkpoint=>{assert.equal(checkpoint.kind,'synthesise');return 'Agreed.'},
    publish:()=>({markdownPath:'dispatch.md',htmlPath:'dispatch.html'})})
  assert.ok(job.created)
  let result:Awaited<typeof job.done>|undefined
  try {
    for(const slot of [1,2,3]){
      await entered[slot-1]!.promise
      assert.deepEqual(observations.get(slot),{notified:true,intentBeforeSend:true})
    }
    for(const slot of [1,2,3])answers[slot-1]!.resolve(JSON.stringify({turn:`answer-${slot}`,consensus_reached:true,recommend_stopping:true}))
    result=await job.done
  } finally {
    for(const slot of [1,2,3])answers[slot-1]!.resolve(JSON.stringify({turn:`answer-${slot}`,consensus_reached:true,recommend_stopping:true}))
    await job.done.catch(()=>{})
  }
  assert.equal(result?.status,'published')
})

test('unverifiable owners cannot create even an acceptance record', async t=>{
  const root = await mkdtemp(join(tmpdir(),'debate-job-')); t.after(()=>rm(root,{recursive:true,force:true}))
  const fixture=checkpointClient(), panel=createManualPanel(fixture.input)
  await assert.rejects(jobs.startManualJob({root,project:'test-project',owner:{...fixture.owner,agent:'not-current'},messageID:'bad',request:req,panel,coordinate:async()=>''}),/owner agent/)
  const {readdir}=await import('node:fs/promises'); assert.deepEqual(await readdir(root),[])
})

test('interrupted round delivers only durable partial evidence and never publishes a final transcript',async t=>{
  const root=await mkdtemp(join(tmpdir(),'debate-partial-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const f=checkpointClient(), native=createManualPanel(f.input)
  let delivered:unknown
  const job=await jobs.startManualJob({root,project:'test-project',owner:f.owner,messageID:'failed',request:req,
    panel:{...native,prompt:async m=>{if(m.participant.agent==='two')throw new Error('definite failure');return JSON.stringify({turn:m.participant.agent})}},
    coordinate:async()=>assert.fail('No final synthesis for an incomplete panel'),publish:()=>assert.fail('No final publication'),notify:async v=>{delivered=v}})
  assert.ok(job.created);const outcome=await job.done;assert.equal(outcome.status,'interrupted');assert.deepEqual(delivered,outcome)
  assert.deepEqual((outcome as any).completedTurns,[{round:1,slot:1,turn:'one'},{round:1,slot:3,turn:'three'}])
})

test('unwritable canonical turn still stops children and notifies the owner',async t=>{
  const root=await mkdtemp(join(tmpdir(),'manual-storage-failure-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const f=checkpointClient(),panel=createManualPanel(f.input),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  let notice:any,count=0
  const job=await jobs.startManualJob({root,project:'p',owner:f.owner,messageID:'store',request:req,panel:{...panel,prompt:async()=>{if(++count===3)started.resolve();await release.promise;return '{"turn":"data"}'}},
    coordinate:async()=>assert.fail('No synthesis'),notify:async v=>{notice=v},publish:()=>assert.fail('No publication')})
  assert.ok(job.created);await started.promise
  await mkdir(join(dirname(job.receipt.previewPath),'000000000007.json'));release.resolve()
  await job.done.catch(()=>{});assert.equal(notice?.status,'interrupted');assert.ok(notice.journalError)
  assert.equal(f.calls.filter(c=>c.method==='abort').length,3);assert.equal(count,3)
})
