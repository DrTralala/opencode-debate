import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import * as store from '../src/manual-debate/store.ts'
import {createManualPlugin} from '../src/manual-debate/plugin.ts'
import {checkpointClient} from './fixtures/checkpoint-client.ts'
import {DEBATE_REGISTRY} from '../src/participants.ts'

const owner={directory:'/project',agent:'build',sessionID:'s1'}
const request={topic:'topic',token:'tok',mode:'ask' as const,limit:2,participants:['a','b','c']}

test('after writer death recovery reports durable evidence to its owner only; never adopts a live job',async t=>{
  const root=await mkdtemp(join(tmpdir(),'manual-crash-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const js=`import {openManualJournal} from ${JSON.stringify(new URL('../src/manual-debate/store.ts',import.meta.url).href)};
    const j=await openManualJournal(process.argv[1],'p',${JSON.stringify(owner)},'m',${JSON.stringify(request)});
    await j.append({kind:'turn',round:1,turn:{slot:1,response:{turn:'saved'}}});
    await j.append({kind:'pending-coordinator',checkpoint:{kind:'ask'}});process.send('ready');setInterval(()=>{},10000)`
  const child=spawn(process.execPath,['--input-type=module','-e',js,root],{stdio:['ignore','ignore','inherit','ipc']})
  t.after(()=>{if(child.exitCode===null && !child.signalCode)child.kill('SIGKILL')})
  await once(child,'message'); assert.equal(typeof store.recoverManualJournals,'function')
  assert.deepEqual(await store.recoverManualJournals(root,'p',owner),[])
  const exit=once(child,'exit');child.kill('SIGKILL');await exit
  const [snapshot]=await store.recoverManualJournals(root,'p',owner)
  assert.equal(snapshot.state,'interrupted');assert.equal(snapshot.turnCount,1);assert.equal(snapshot.lastPhase,'pending-coordinator')
  assert.deepEqual(await store.recoverManualJournals(root,'p',{...owner,agent:'other'}),[])
  assert.deepEqual(await store.recoverManualJournals(root,'other-project',owner),[])
  assert.equal((await readdir(snapshot.directory)).length,3,'recovery must not write or republish anything')
})

test('a new plugin reports the pending notice in the owning user turn without making a model call',async t=>{
  const root=await mkdtemp(join(tmpdir(),'manual-recover-hook-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const f=checkpointClient();Object.assign(f.input.client,{path:{get:async()=>({data:{state:root}})}})
  const j=await store.openManualJournal(root,f.input.project.id,f.owner,'cmd-1',request)
  await j.append({kind:'publication-intent',slug:'topic'});await j.close()
  const hooks=createManualPlugin(f.input,DEBATE_REGISTRY,()=>{})
  const msg=async(id:string)=>{
    const parts:any[]=[{id:'prt_'+id,type:'text',text:'A separate question'}]
    await hooks['chat.message']!({sessionID:f.owner.sessionID},{message:{id,role:'user',...f.owner} as never,parts})
    return parts
  }
  const p=await msg('msg_test');assert.equal(p[0].text,'A separate question');assert.equal(p.length,2)
  assert.match(p[1].text,/publication-intent/);assert.match(p[1].text,/not replayed/i);assert.match(p[1].text,new RegExp(j.id))
  assert.equal((await msg('msg_test2')).length,1);assert.equal(f.modelCalls(),0)
})

test('published evidence survives delivery uncertainty; confirmed delivery needs no notification',async t=>{
  const root=await mkdtemp(join(tmpdir(),'manual-outbox-'));t.after(()=>rm(root,{recursive:true,force:true}))
  for(const m of ['unsent','uncertain','delivered']){
    const j=await store.openManualJournal(root,'p',owner,m,request)
    await j.append({kind:'outcome',value:{status:'published',markdownPath:'saved.md',htmlPath:'saved.html'}})
    if(m!=='unsent')await j.append({kind:'delivery-intent',id:j.id})
    if(m==='delivered')await j.append({kind:'delivered',id:j.id})
    await j.close()
  }
  const snapshots=await store.recoverManualJournals(root,'p',owner)
  assert.deepEqual(snapshots.map(s=>s.state).sort(),['delivery-unconfirmed','notification-pending'])
  assert.ok(snapshots.every(s=>s.markdownPath==='saved.md' && s.htmlPath==='saved.html'))
})
