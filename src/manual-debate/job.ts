import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { ManualCommandRequest } from '../debate.ts'
import type { ManualPanel, Owner, PanelMember } from '../auto-debate/types.ts'
import { persistDebateTranscript, type TranscriptPersistenceResult } from '../transcript-persistence.ts'
import { runManualRounds } from './manager.ts'
import { createPreview } from './preview.ts'
import { openManualJournal } from './store.ts'
import { assembleTranscript } from './transcript.ts'
import type { SealedRound } from './policy.ts'

export type Checkpoint = Readonly<{id:string; jobID:string; owner:Owner; topic:string; rounds:readonly SealedRound[];
  limit:number; extensions:readonly string[]} & ({kind:'ask'|'discretion'|'synthesise'} |
  {kind:'repair'; slot:number; round:number; raw:string; diagnostic:string})>

type CompletedTurn = {round:number;slot:number;turn:string}
type Outcome = {status:'published'; synthesis:string} & TranscriptPersistenceResult | {status:'interrupted'; reason:string; pendingStops:string[];completedTurns:CompletedTurn[]}

export type JobOptions = {root:string; project:string; owner:Owner; messageID:string; request:ManualCommandRequest;
  panel:Pick<ManualPanel,'createParticipant'|'restrictions'|'prompt'|'abort'>;
  /** The adapter must correlate each reply to the exact request and owner,
   * and honour the signal while waiting for an idle owner or user decision. */
  coordinate(checkpoint:Checkpoint, signal:AbortSignal):Promise<string>;
  notify?:(outcome:Outcome & {journalError?:string}, signal:AbortSignal)=>Promise<void>;
  publish?:(md:string,slug:string)=>TranscriptPersistenceResult}

export async function startManualJob(options:JobOptions) {
  const {owner,request,panel} = options
  const restrictions = await panel.restrictions(owner)
  const participants = request.participants.map(p=>p.agent)
  const journal = await openManualJournal(options.root,options.project,owner,options.messageID,{...request,participants})
  const receipt = {id:journal.id,previewPath:join(journal.directory,'preview.html')}
  if (!journal.created) {
    try {
      const entries = await journal.read()
      return {created:false as const,receipt,outcome:entries.findLast(e=>e.kind==='outcome')?.value}
    } finally { await journal.close() }
  }
  const abort = new AbortController(), {signal} = abort
  const members:PanelMember[] = [], rounds:SealedRound[] = [], extensions:string[] = [], diagnostics:string[] = []
  const stops = new Map<string,Promise<boolean>>()
  const completedTurns:CompletedTurn[]=[]
  function stop(member:PanelMember) {
    if (!stops.has(member.sessionID)) stops.set(member.sessionID,panel.abort(member).then(()=>true,()=>false))
    return stops.get(member.sessionID)!
  }
  let limit = request.limit
  async function coordinate(details: {kind:'ask'|'discretion'|'synthesise'}|{kind:'repair'; slot:number; round:number; raw:string; diagnostic:string}) {
    const checkpoint:Checkpoint = {...details,id:randomUUID(),jobID:journal.id,owner,topic:request.topic,rounds:[...rounds],limit,extensions:[...extensions]}
    signal.throwIfAborted()
    await journal.append({kind:'pending-coordinator',checkpoint})
    signal.throwIfAborted()
    const result = await options.coordinate(checkpoint,signal)
    signal.throwIfAborted()
    await journal.append({kind:'coordinator-reply',id:checkpoint.id,result})
    return result
  }
  async function run():Promise<Outcome> {
    let preview:Awaited<ReturnType<typeof createPreview>>|undefined
    let previewProblem:string|undefined
    try {
      for (const participant of request.participants) {
        signal.throwIfAborted()
        const member = await panel.createParticipant(owner,participant,restrictions)
        members.push(member)
        await journal.append({kind:'member-bound',slot:members.length,member})
      }
      try { preview = await createPreview(journal.directory,{topic:request.topic,participants},e=>{if (e) previewProblem=e}) }
      catch (e) { previewProblem=String(e) }
      for (;;) {
        const boundary = await runManualRounds({...request,limit},rounds,{
          prompt:async (slot,round,text,onDispatched)=>{
            await journal.append({kind:'dispatch-intent',slot,round}); signal.throwIfAborted()
            return panel.prompt(members[slot-1],text,onDispatched)
          },
           persistTurn:async(round,turn)=>{signal.throwIfAborted(); await journal.append({kind:'turn',round,turn});completedTurns.push({round,slot:turn.slot,turn:turn.response.turn})},
          persistRound:async round=>{signal.throwIfAborted(); await journal.append({kind:'sealed',round}); rounds.push(round)},
          offerPreview:()=>preview?.offer([...rounds]),
          diagnostic:async(slot,round,message)=>{diagnostics.push(`Round ${round}, Participant ${slot}: ${message}`); await journal.append({kind:'diagnostic',slot,round,message})},
          repairSyntax:(slot,round,raw,diagnostic)=>coordinate({kind:'repair',slot,round,raw,diagnostic}),
        },signal)
        if (boundary==='synthesise') break
        // The coordinator adapter returns a verified user count, an authorised
        // discretionary +1, or zero to synthesise. Never parse participant text.
        const result = await coordinate({kind:boundary})
        if (!/^\d+$/.test(result) || !Number.isSafeInteger(limit+Number(result))) throw new Error('Invalid coordinator extension count')
        const extra = Number(result)
        const decision = `After round ${rounds.length}: ${extra ? `extend by ${extra}` : 'stop and synthesise'}.`
        await journal.append({kind:'extension',extra,decision}); extensions.push(decision)
        if (!extra) break
        limit += extra
      }
      const synthesis = await coordinate({kind:'synthesise'})
      if (!synthesis.trim()) throw new Error('No final synthesis supplied')
      const markdown = assembleTranscript({...request,participants,rounds,extensions,diagnostics,synthesis})
      const slug = request.topic.toLowerCase().replace(/[^a-z0-9]+/g,'-').slice(0,64).replace(/^-|-$/g,'') || 'manual-debate'
      await journal.append({kind:'publication-intent',slug}); signal.throwIfAborted()
      const publish = options.publish ?? ((md,s)=>persistDebateTranscript(md,s,{directory:owner.directory}))
      return {status:'published',synthesis,...publish(markdown,slug)}
    } catch (error) {
      abort.abort(error)
      const results = await Promise.all(members.map(stop))
      return {status:'interrupted',reason:error instanceof Error?error.message:String(error),pendingStops:members.filter((_,i)=>!results[i]).map(m=>m.sessionID),completedTurns:completedTurns.sort((a,b)=>a.round-b.round||a.slot-b.slot)}
    } finally {
      try { await preview?.close() } catch(e) { previewProblem=String(e) }
      if (previewProblem) await journal.append({kind:'preview-error',message:previewProblem})
    }
  }
  let terminal = false
  const done = run().then(async value=>{
    try {
      await journal.append({kind:'outcome',value})
      if(options.notify)await journal.append({kind:'delivery-intent',id:receipt.id})
    }catch(error){
      // The journal cannot confirm delivery. Notify once without attempting
      // to run the panel or publish again; recovery remains read-only.
      await options.notify?.({...value,journalError:'Final journal state unconfirmed'},signal)
      throw error
    }
    if(options.notify){
      await options.notify(value,signal)
      await journal.append({kind:'delivered',id:receipt.id})
    }
    return value
  }).finally(()=>{terminal=true; return journal.close()})
  return {created:true as const,receipt,done,cancel(reason:string) {
    if (terminal) return done
    abort.abort(new Error(reason)); for (const member of members) void stop(member)
    return done
  }}
}
