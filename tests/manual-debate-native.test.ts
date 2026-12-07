import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import {once} from 'node:events'
import { createOpencodeClient } from '@opencode-ai/sdk'
import { createManualPanel } from '../src/auto-debate/opencode.ts'
import { checkpointClient } from './fixtures/checkpoint-client.ts'
import { freePort, startServer, stopServer, writeCompletion, readBody } from './fixtures/auto-debate-full-plugin.ts'
import { isReviewedNativeVersion, isolatedEnvironment } from './fixtures/auto-debate-runtime.ts'

// Native contract: a slash command's opaque ticket survives to chat.message;
// the short receipt tool is bound to that user message, not to later prompts.
test('manual panel reports dispatch at the native SDK call before its promise resolves', async () => {
  const fixture = checkpointClient(), panel = createManualPanel(fixture.input)
  const restrictions = await panel.restrictions(fixture.owner)
  const member = await panel.createParticipant(fixture.owner,
    {agent:'one',model:'fake/fake-model',description:'Test participant'},restrictions)
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const nativePrompt = fixture.session.prompt
  fixture.session.prompt = async request => {
    entered.resolve()
    await release.promise
    return nativePrompt(request)
  }
  let dispatched = false
  const answer = panel.prompt(member,'return a final answer',()=>{dispatched=true})
  try {
    await entered.promise
    assert.equal(dispatched,true)
  } finally {
    release.resolve()
    await answer
  }
})

test('native v1.19.6 titles a default manual root from its topic and preserves an existing title', {
  skip:process.env.OPENCODE_MANUAL_TITLE_NATIVE_TEST !== '1', timeout:120_000,
},async t=>{
  const workspace=await mkdtemp('/tmp/opencode/manual-title-native-');t.after(()=>rm(workspace,{recursive:true,force:true}))
  const project=join(workspace,'project'),plugins=join(project,'.opencode/plugins'),events=join(workspace,'events')
  const paths={home:join(workspace,'home'),temporary:join(workspace,'tmp'),xdgConfig:join(workspace,'config'),xdgCache:join(workspace,'cache'),xdgData:join(workspace,'data'),xdgState:join(workspace,'state')}
  await Promise.all([...Object.values(paths),plugins,join(workspace,'managed-config')].map(p=>mkdir(p,{recursive:true})))
  const env=isolatedEnvironment({...paths,events}),bin=env.OPENCODE_BIN??'opencode'
  env.npm_config_offline='true'
  const version=execFileSync(bin,['--version'],{env,encoding:'utf8'}).trim()
  // This focused manual probe is deliberately pinned locally; do not broaden
  // the shared reviewed-version guard used by the automatic-debate probes.
  assert.equal(version,'1.19.6')
  execFileSync('git',['init','--quiet'],{cwd:project,env})

  const topic='Should teams establish a migration checklist before adopting the Mercury workflow?'
  const derivedTitle='Mercury workflow migration checklist'
  const trace:string[]=[]
  const titleRequests:{topicInUserContent:boolean;guidanceInUserContent:boolean;guidanceRoles:string[]}[]=[]
  let manualCallIssued=false
  const provider=createServer(async(req,res)=>{
    trace.push(`provider:${req.method}:${req.url}`)
    const body=await readBody(req) as Record<string,unknown>
    const messages=body.messages as {role:string;content:unknown}[]
    const serialized=JSON.stringify(messages)
    if(serialized.includes('Generate a title for this conversation:')){
      const userContent=JSON.stringify(messages.filter(message=>message.role==='user'))
      const guidance='Call start_manual_debate with no arguments'
      const topicInUserContent=userContent.includes(topic),guidanceInUserContent=userContent.includes(guidance)
      const guidanceRoles=messages.filter(message=>JSON.stringify(message.content).includes(guidance)).map(message=>message.role)
      titleRequests.push({topicInUserContent,guidanceInUserContent,guidanceRoles})
      trace.push(`title-request:topic=${topicInUserContent}:guidance-in-user=${guidanceInUserContent}:guidance-roles=${guidanceRoles.join(',')}`)
      writeCompletion(res,body,topicInUserContent?derivedTitle:'Generic conversation');return
    }
    const participant=/You are Participant (\d) in a neutral debate\. Round (\d)/.exec(serialized)
    if(participant){writeCompletion(res,body,JSON.stringify({turn:`participant-${participant[1]}-round-${participant[2]}`}));return}
    if(serialized.includes('Write the final debate synthesis')){writeCompletion(res,body,'The participants produced a usable first-round synthesis.');return}
    if(!manualCallIssued&&serialized.includes(topic)){
      manualCallIssued=true
      writeCompletion(res,body,'Receipt finished',[{id:'call_title_probe',type:'function',function:{name:'start_manual_debate',arguments:'{}'}}]);return
    }
    writeCompletion(res,body,'Fixture response.')
  })
  const providerPort=await freePort();await new Promise<void>(resolve=>provider.listen(providerPort,'127.0.0.1',resolve))
  t.after(()=>new Promise<void>(resolve=>{provider.closeAllConnections();provider.close(()=>resolve())}))
  const config={model:'probe/fake-model',small_model:'probe/fake-model',enabled_providers:['probe'],
    provider:{probe:{npm:'@ai-sdk/openai-compatible',options:{baseURL:`http://127.0.0.1:${providerPort}/v1`,apiKey:'local-test'},models:{'fake-model':{name:'test'}}}},
    agent:Object.fromEntries(['a','b','c'].map(name=>[name,{mode:'subagent',model:'probe/fake-model',description:'fixture participant',permission:'deny'}])),
    command:{debate:{template:'$ARGUMENTS'}},permission:{start_manual_debate:'allow'}}
  await writeFile(join(project,'opencode.json'),JSON.stringify(config))
  await writeFile(join(plugins,'manual.ts'),`import { createServer } from ${JSON.stringify(new URL('../index.ts',import.meta.url).href)};
export default input=>createServer(()=>({participants:['a','b','c'].map(agent=>({agent,model:'probe/fake-model',description:'fixture'})),sets:{main:['a','b','c']},defaultSet:'main'}))(input);`)

  const port=await freePort(),diagnostics:string[]=[],host=await startServer(bin,project,port,env,diagnostics,true),hostLogs:string[]=[]
  host.stdout?.on('data',(chunk:Buffer)=>hostLogs.push(...chunk.toString().split('\n').filter(Boolean)))
  host.stderr?.on('data',(chunk:Buffer)=>hostLogs.push(...chunk.toString().split('\n').filter(Boolean)))
  t.after(()=>stopServer(host))
  const client=createOpencodeClient({baseUrl:`http://127.0.0.1:${port}`,fetch:async request=>{
    trace.push(`host:${request.method}:${new URL(request.url).pathname}`)
    try{const response=await fetch(request,{signal:AbortSignal.timeout(20_000)});trace.push(`status:${response.status}`);return response}
    catch(error){throw new Error(JSON.stringify({trace,diagnostics,hostLogs}),{cause:error})}
  }}),query={directory:project}
  let ready=false,lastRead:unknown
  for(let attempt=0;attempt<3&&!ready;attempt++)try{ready=(await client.project.current({query})).data?.worktree===project}catch(error){lastRead=error}
  if(!ready)throw lastRead??new Error('Project lookup did not identify the isolated title fixture')

  const root=await client.session.create({query,body:{agent:'build',model:{providerID:'probe',id:'fake-model'}} as never})
  assert.ok(root.data?.id,JSON.stringify(root.error));const rootID=root.data.id
  assert.equal(root.data.parentID,undefined)
  async function waitFor(label:string,read:()=>Promise<boolean>){for(let i=0;i<200;i++){if(await read())return;await delay(50)}throw new Error(`Timed out: ${label}; titles=${JSON.stringify(titleRequests)}; trace=${JSON.stringify(trace)}; diagnostics=${JSON.stringify(diagnostics)}; logs=${JSON.stringify(hostLogs)}`)}
  const command=await client.session.command({path:{id:rootID},query,body:{command:'debate',arguments:`--rounds 1 ${topic}`}})
  assert.ok(!command.error,JSON.stringify({error:command.error,diagnostics}))
  const history=(await client.session.messages({path:{id:rootID},query})).data??[]
  const receipt=history.flatMap(message=>message.parts).find(part=>part.type==='tool'&&part.tool==='start_manual_debate')
  assert.ok(receipt?.type==='tool'&&receipt.state.status==='completed',JSON.stringify({receipt,manualCallIssued,diagnostics,logs:hostLogs}))
  const accepted=JSON.parse(receipt.state.output),directory=dirname(accepted.previewPath)
  const user=history.find(m=>m.info.role==='user')
  assert.ok(user?.info.role==='user')
  assert.deepEqual(user.parts.filter(p=>p.type==='text'&&!p.synthetic).map(p=>p.type==='text'?p.text:''),[topic])
  assert.match(user.info.system??'',/Call start_manual_debate with no arguments/)

  await waitFor('topic-derived native title',async()=>(await client.session.get({path:{id:rootID},query})).data?.title===derivedTitle)
  assert.equal(titleRequests.length,1)
  assert.deepEqual(titleRequests[0],{topicInUserContent:true,guidanceInUserContent:false,guidanceRoles:['system']})
  assert.equal((await client.session.get({path:{id:rootID},query})).data?.title,derivedTitle)

  const existingTitle='Keep this existing native title'
  const existing=await client.session.create({query,body:{agent:'build',model:{providerID:'probe',id:'fake-model'},title:existingTitle} as never})
  assert.ok(existing.data?.id,JSON.stringify(existing.error))
  const ordinary=await client.session.prompt({path:{id:existing.data.id},query,body:{agent:'build',parts:[{type:'text',text:'Preserve the title on this existing session.'}]}})
  assert.ok(!ordinary.error,JSON.stringify(ordinary.error))
  assert.equal((await client.session.get({path:{id:existing.data.id},query})).data?.title,existingTitle)
  assert.equal(titleRequests.length,1,'an explicitly titled root must not invoke title generation')
  await waitFor('fake-provider manual job delivery',async()=>{
    const records=await Promise.all((await readdir(directory)).filter(name=>name.endsWith('.json')).map(async name=>JSON.parse(await readFile(join(directory,name),'utf8'))))
    return records.some(record=>record.kind==='delivered')
  })
})

test('native manual job releases the same parent, previews a sealed round and uses its main agent for synthesis', {
  skip:process.env.OPENCODE_MANUAL_NATIVE_TEST !== '1', timeout:180_000,
},async t=>{
  const workspace=await mkdtemp('/tmp/opencode/manual-command-'); t.after(()=>rm(workspace,{recursive:true,force:true}))
  const project=join(workspace,'project'), plugins=join(project,'.opencode/plugins'), events=join(workspace,'events')
  const paths={home:join(workspace,'home'),temporary:join(workspace,'tmp'),xdgConfig:join(workspace,'config'),xdgCache:join(workspace,'cache'),xdgData:join(workspace,'data'),xdgState:join(workspace,'state')}
  await Promise.all([...Object.values(paths),plugins,join(workspace,'managed-config')].map(p=>mkdir(p,{recursive:true})))
  const env=isolatedEnvironment({...paths,events}), bin=env.OPENCODE_BIN ?? 'opencode'
  assert.ok(isReviewedNativeVersion(execFileSync(bin,['--version'],{env,encoding:'utf8'}).trim()))
  execFileSync('git',['init','--quiet'],{cwd:project,env})
  const trace:string[]=[], roundPrompts:{slot:number; round:number; session:string; text:string}[]=[]
  const third=Promise.withResolvers<void>(), second=Promise.withResolvers<void>(); t.after(()=>{third.resolve();second.resolve()})
  const crashGate=Promise.withResolvers<void>();t.after(()=>crashGate.resolve())
  const provider=createServer(async(req,res)=>{
    trace.push(`provider:${req.method}:${req.url}`)
    const body=await readBody(req) as Record<string,unknown>
    const messages=body.messages as {role:string;content:unknown}[]
    const text=JSON.stringify(messages.findLast(m=>m.role==='user')?.content) ?? ''
    const match=/You are Participant (\d) in a neutral debate\. Round (\d)/.exec(text)
    if(match){const slot=Number(match[1]),round=Number(match[2]);roundPrompts.push({slot,round,session:String(req.headers['x-opencode-session-id']),text})
      if(text.includes('hold for restart')){await crashGate.promise;return}
      if(slot===3 && round===1)await third.promise
      if(round===2)await second.promise
      writeCompletion(res,body,JSON.stringify({turn:`slot-${slot}-round-${round}`,...(round===1?{}:{consensus_reached:true,recommend_stopping:true})}));return
    }
    if(text.includes('Write the final debate synthesis') || text.includes('UNRELATED_PARENT_WORK')){
      const synthesis=text.includes('Write the final debate synthesis')
      writeCompletion(res,body,synthesis?'Agreed after two rounds.':'Unrelated work complete.',messages.at(-1)?.role==='user' ? [{id:synthesis?'call_restricted':'call_ordinary',type:'function',function:{name:'fixture_counter',arguments:'{}'}}]:undefined);return
    }
    const call=messages.at(-1)?.role==='user' && JSON.stringify(messages.at(-1)?.content).includes('start_manual_debate')
    writeCompletion(res,body,'Receipt finished',call?[{id:'call_receipt',type:'function',function:{name:'start_manual_debate',arguments:'{}'}}]:undefined)
  })
  const providerPort=await freePort(); await new Promise<void>(r=>provider.listen(providerPort,'127.0.0.1',r))
  t.after(()=>{provider.closeAllConnections(); provider.close()})
  const config={model:'probe/fake-model',small_model:'probe/fake-model',enabled_providers:['probe'],
    provider:{probe:{npm:'@ai-sdk/openai-compatible',options:{baseURL:`http://127.0.0.1:${providerPort}/v1`,apiKey:'local-test'},models:{'fake-model':{name:'test'}}}},
    agent:Object.fromEntries(['a','b','c'].map(name=>[name,{mode:'subagent',model:'probe/fake-model',description:'fixture participant',permission:'deny'}])),command:{debate:{template:'$ARGUMENTS'}},permission:{start_manual_debate:'allow'}}
  await writeFile(join(project,'opencode.json'),JSON.stringify(config))
  await writeFile(join(plugins,'manual.ts'),`import { createServer } from ${JSON.stringify(new URL('../index.ts',import.meta.url).href)};
import { appendFileSync } from 'node:fs';
import { tool } from '@opencode-ai/plugin';
export default async input=>{const hooks=await createServer(()=>({participants:['a','b','c'].map(agent=>({agent,model:'probe/fake-model',description:'fixture'})),sets:{main:['a','b','c']},defaultSet:'main'}))(input);
return {...hooks,tool:{...hooks.tool,fixture_counter:tool({description:'Harmless local test counter',args:{},async execute(){appendFileSync(${JSON.stringify(events+'.counter')},'ran\\n');return 'counted'}})}}};`)
  const port=await freePort(), diagnostics:string[]=[]; const host=await startServer(bin,project,port,env,diagnostics,true); t.after(()=>stopServer(host))
  host.stderr?.on('data',(chunk:Buffer)=>{for(const line of chunk.toString().split('\n')){const item=/message=("[^"]*"|[^ ]+)/.exec(line); if(item)trace.push(item[0])} if(trace.length>80)trace.splice(0,trace.length-80)})
  const client=createOpencodeClient({baseUrl:`http://127.0.0.1:${port}`,fetch:async request=>{
    const path=new URL(request.url).pathname; trace.push(`host:${request.method}:${path}`)
    try {const response=await fetch(request,{signal:AbortSignal.timeout(25_000)});trace.push(`status:${response.status}`);return response}
    catch(error){throw new Error(JSON.stringify({trace,diagnostics}),{cause:error})}
  }}), query={directory:project}
  // The TCP listener opens before project bootstrap. Retry only this read,
  // never the command or another request that can start paid work.
  let projectReady=false, lastRead:unknown
  for(let attempt=0;attempt<3 && !projectReady;attempt++) {
    try { projectReady=(await client.project.current({query})).data?.worktree===project }
    catch(error){lastRead=error}
  }
  if(!projectReady)throw lastRead ?? new Error('Project lookup did not identify the fixture directory')
  const session=await client.session.create({query,body:{agent:'build',model:{providerID:'probe',id:'fake-model'},title:'Receipt test'} as never})
  assert.ok(session.data?.id,JSON.stringify(session.error)); const id=session.data.id
  const command=await client.session.command({path:{id},query,body:{command:'debate',arguments:'--rounds 2 one topic'}})
  assert.ok(!command.error,JSON.stringify(command.error))
  const history=(await client.session.messages({path:{id},query})).data ?? []
  const receipt=history.flatMap(m=>m.parts).find(p=>p.type==='tool' && p.tool==='start_manual_debate')
  assert.ok(receipt?.type==='tool' && receipt.state.status==='completed',JSON.stringify({receipt, diagnostics, turns:history.map(m=>m.info.role)}))
  const accepted=JSON.parse(receipt.state.output), directory=dirname(accepted.previewPath)
  const recorded=JSON.parse(await readFile(join(directory,'000000000000.json'),'utf8'))
  assert.equal(recorded.messageID,history.find(m=>m.info.role==='user')?.info.id)
  assert.equal(recorded.owner.sessionID,id); assert.equal(recorded.owner.agent,'build');assert.equal(recorded.request.topic,'one topic')
  async function entries(){return Promise.all((await readdir(directory)).filter(n=>n.endsWith('.json')).map(async n=>JSON.parse(await readFile(join(directory,n),'utf8'))))}
  async function wait(label:string,read:()=>Promise<boolean>){for(let i=0;i<200;i++){if(await read())return; await delay(50)}throw new Error(`Timed out: ${label}; prompts=${JSON.stringify(roundPrompts.map(({slot,round})=>[slot,round]))}; result=${await readFile(events+'.done','utf8').catch(()=>'(pending)')}`)}
  try {
    await wait('three concurrent native participants',async()=>roundPrompts.length===3)
    const independent=await client.session.prompt({path:{id},query,body:{agent:'build',parts:[{type:'text',text:'UNRELATED_PARENT_WORK'}]}})
    assert.ok(JSON.stringify(independent.data).includes('Unrelated work complete.'));assert.equal(roundPrompts.length,3)
    third.resolve();await wait('all next-round prompts',async()=>roundPrompts.length===6)
    for(const p of roundPrompts.filter(p=>p.round===2)){
      assert.equal(p.session,roundPrompts.find(q=>q.round===1 && q.slot===p.slot)?.session)
      for(const peer of [1,2,3])assert.equal(p.text.includes(`slot-${peer}-round-1`),peer!==p.slot)
    }
    await wait('first round HTML',async()=>/slot-3-round-1/.test(await readFile(accepted.previewPath,'utf8').catch(()=>'')))
    second.resolve();await wait('final delivery',async()=>(await entries()).some(e=>e.kind==='delivered'))
    const outcome=(await entries()).find(e=>e.kind==='outcome')?.value;assert.equal(outcome?.status,'published',JSON.stringify(outcome))
    assert.match(await readFile(outcome.htmlPath,'utf8'),/Agreed after two rounds/)
    const history=(await client.session.messages({path:{id},query})).data ?? []
    const counted=history.flatMap(m=>m.parts).filter(p=>p.type==='tool' && p.tool==='fixture_counter')
    assert.deepEqual(counted.map(p=>p.type==='tool' && p.state.status),['completed','error']);assert.equal(await readFile(events+'.counter','utf8'),'ran\n')
    const crashCommand=await client.session.command({path:{id},query,body:{command:'debate',arguments:'--rounds 2 hold for restart'}})
    assert.ok(!crashCommand.error)
    await wait('all three prompts held across process death',async()=>roundPrompts.length===9)
    const exit=once(host,'exit');host.kill('SIGKILL');await exit;crashGate.resolve()
    const restarted=await startServer(bin,project,port,env,diagnostics,true);t.after(()=>stopServer(restarted))
    let ready=false
    for(let attempt=0;attempt<3&&!ready;attempt++)try{ready=(await client.project.current({query})).data?.worktree===project}catch{/* bootstrap read only */}
    assert.equal(ready,true)
    const resumed=await client.session.prompt({path:{id},query,body:{agent:'build',parts:[{type:'text',text:'Report the saved debate status.'}]}})
    assert.ok(!resumed.error,JSON.stringify(resumed.error))
    const recovered=(await client.session.messages({path:{id},query})).data?.flatMap(m=>m.parts).filter(p=>p.type==='text'&&p.text.startsWith('Manual debate recovery:'))
    assert.equal(recovered?.length,1);assert.match(JSON.stringify(recovered),/dispatch-intent/);assert.equal(roundPrompts.length,9)
  } finally {third.resolve();second.resolve()}
})
