import assert from 'node:assert/strict'
import test from 'node:test'
import { runManualRounds, type RoundPorts } from '../src/manual-debate/manager.ts'
import type { SealedRound } from '../src/manual-debate/policy.ts'

function ports(overrides: Partial<RoundPorts>): RoundPorts {
  return {
    prompt: async () => '{"turn":"first"}', persistTurn: async () => {}, persistRound: async () => {},
    diagnostic: async () => {}, repairSyntax: async () => { throw new Error('unexpected repair') },
    offerPreview: () => {}, ...overrides,
  }
}
const request = {topic: 'Which option?', token: 'fixture', limit: 2, mode: 'ask' as const}

test('record canonical arrivals individually; dispatch next round without waiting for preview', async () => {
  const c = Promise.withResolvers<string>()
  const twoSaved = Promise.withResolvers<void>()
  const releasePreview = Promise.withResolvers<void>()
  const stored: number[] = []
  const snapshots: SealedRound[] = []
  const prompts: [number, number, string][] = []
  const work = runManualRounds(request, [], ports({
    prompt: async (slot, round, prompt) => {
      prompts.push([slot, round, prompt]); return round === 1 ? slot === 3 ? c.promise : JSON.stringify({turn: `answer-${slot}`})
        : JSON.stringify({turn:'done', consensus_reached:true, recommend_stopping:true})
    },
    persistTurn: async (_round, {slot}) => { stored.push(slot); if (stored.length === 2) twoSaved.resolve() },
    persistRound: async r => { snapshots.push(r) },
    offerPreview: () => releasePreview.promise,
  }), new AbortController().signal)
  await twoSaved.promise
  assert.deepEqual(stored, [1, 2]); assert.equal(prompts.length, 3); assert.equal(snapshots.length, 0)
  c.resolve('{"turn":"answer-3"}')
  try {
    assert.equal(await work, 'synthesise')
    assert.equal(prompts.length, 6); assert.equal(snapshots.length, 2)
    assert.match(prompts[3][2], /answer-2/); assert.match(prompts[3][2], /answer-3/); assert.doesNotMatch(prompts[3][2], /answer-1/)
  } finally { releasePreview.resolve() }
})

test('semantic correction is directed to its own slot; syntax repair never re-prompts that participant', async () => {
  const calls: number[] = []; const diagnostics: string[] = []
  const answers = ['{"turn":"repaired",}', '{}', '{"turn":"ok"}']
  const boundary = await runManualRounds({...request, limit:1}, [], ports({
    prompt: async slot => { calls.push(slot); const raw = answers[slot-1]; answers[slot-1] = '{"turn":"corrected"}'; return raw },
    diagnostic: async (_slot, _round, message) => { diagnostics.push(message) },
    repairSyntax: async () => '{"turn":"repaired"}',
  }), new AbortController().signal)
  assert.equal(boundary, 'synthesise'); assert.deepEqual(calls, [1,2,3,2]); assert.equal(diagnostics.length, 2)
})

test('unverified syntax repair never substitutes coordinator votes for a participant',async()=>{
  let corrected=0
  const boundary=await runManualRounds(request,[],ports({prompt:async(slot,round,text)=>{
    if(round===1)return '{"turn":"first"}'
    if(slot!==1)return '{"turn":"done","consensus_reached":true,"recommend_stopping":true}'
    if(text.includes('Correct your previous')){corrected++;return '{"turn":"no","consensus_reached":false,"recommend_stopping":false}'}
    return '{"turn":"no","consensus_reached":false,"recommend_stopping":false,}'
  },repairSyntax:async()=>'{"turn":"no","consensus_reached":true,"recommend_stopping":true}'}),new AbortController().signal)
  assert.equal(boundary,'ask');assert.equal(corrected,1)
})

test('failure to save one turn is not retried as a participant failure and no round is sealed', async () => {
  let sealed = false; let calls = 0
  await assert.rejects(runManualRounds(request, [], ports({
    prompt: async () => { calls++; return '{"turn":"ok"}' },
    persistTurn: async () => { throw new Error('storage unavailable') }, persistRound: async () => {sealed = true},
  }), new AbortController().signal), /storage unavailable/)
  assert.equal(calls, 3); assert.equal(sealed, false)
})
