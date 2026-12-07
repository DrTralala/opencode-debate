import assert from 'node:assert/strict'
import test from 'node:test'
import { runManualRounds, type RoundPorts } from '../src/manual-debate/manager.ts'
import { sealRound, type SealedRound } from '../src/manual-debate/policy.ts'

function ports(overrides: Partial<RoundPorts>): RoundPorts {
  return {
    prompt: async () => '{"turn":"first"}', persistTurn: async () => {}, persistRound: async () => {},
    diagnostic: async () => {}, repairSyntax: async () => { throw new Error('unexpected repair') },
    offerPreview: () => {}, ...overrides,
  }
}
const request = {topic: 'Which option?', token: 'fixture', limit: 2, mode: 'ask' as const}
const previous = sealRound(1, [1, 2, 3].map(slot => ({slot, response:{turn:`prior-${slot}`}})))

test('later rounds prepare and send one participant at a time while answers overlap', async () => {
  const prompts: {slot:number; round:number; text:string}[] = []
  const answersResolved = new Set<number>()
  const gates = new Map([1, 2, 3].map(slot => [slot, {
    prepared:Promise.withResolvers<void>(), send:Promise.withResolvers<void>(), sent:Promise.withResolvers<void>(),
    answer:Promise.withResolvers<string>(),
  }]))
  const work = runManualRounds(request, [previous], ports({
    prompt: async (slot, round, text, onDispatched) => {
      prompts.push({slot,round,text})
      if (round !== 2) assert.fail(`Unexpected round ${round}`)
      const gate = gates.get(slot)!
      gate.prepared.resolve()
      await gate.send.promise
      onDispatched?.()
      if (onDispatched) gate.sent.resolve()
      return gate.answer.promise
    },
  }), new AbortController().signal)
  const roundTwo = () => prompts.filter(p => p.round === 2)
  let boundary: string | undefined
  try {
    await gates.get(1)!.prepared.promise
    assert.deepEqual(roundTwo().map(({slot}) => slot), [1])
    for (const slot of [1, 2, 3]) {
      gates.get(slot)!.send.resolve()
      await gates.get(slot)!.sent.promise
      if (slot < 3) await gates.get(slot + 1)!.prepared.promise
      assert.deepEqual(roundTwo().map(({slot}) => slot), Array.from({length:slot < 3 ? slot + 1 : slot}, (_,i) => i + 1))
      assert.deepEqual([...answersResolved], [])
    }
    for (const prompt of roundTwo()) {
      for (const peer of [1, 2, 3]) {
        assert.equal(prompt.text.includes(`prior-${peer}`), peer !== prompt.slot)
        assert.equal(prompt.text.includes(`new-${peer}`), false)
      }
    }
    for (const slot of [1, 2, 3]) {
      answersResolved.add(slot)
      gates.get(slot)!.answer.resolve(JSON.stringify({turn:`new-${slot}`, consensus_reached:true, recommend_stopping:true}))
    }
    boundary = await work
  } finally {
    for (const slot of [1, 2, 3]) {
      gates.get(slot)!.send.resolve()
      gates.get(slot)!.answer.resolve(JSON.stringify({turn:`new-${slot}`, consensus_reached:true, recommend_stopping:true}))
    }
    await work.catch(() => {})
  }
  assert.equal(boundary, 'synthesise')
})

test('later-round pre-send failure does not prepare untouched participants', async () => {
  const calls:number[] = []
  await assert.rejects(runManualRounds(request, [previous], ports({
    prompt: async (slot, _round, _text, onDispatched) => {
      calls.push(slot)
      if (slot === 1) throw new Error('pre-send failure')
      onDispatched?.()
      return JSON.stringify({turn:`answer-${slot}`, consensus_reached:true, recommend_stopping:true})
    },
  }), new AbortController().signal), /Round 2, Participant 1: pre-send failure/)
  assert.deepEqual(calls, [1])
})

test('cancellation releases a later-round send gate without dispatching untouched participants', {timeout:2000}, async t => {
  const controller = new AbortController(), entered = Promise.withResolvers<void>(), hold = Promise.withResolvers<void>()
  const calls:number[] = []
  t.after(() => hold.resolve())
  const work = runManualRounds(request, [previous], ports({
    prompt: async (slot, _round, _text, onDispatched) => {
      calls.push(slot)
      if (slot === 1) { entered.resolve(); await hold.promise }
      onDispatched?.()
      return JSON.stringify({turn:`answer-${slot}`, consensus_reached:true, recommend_stopping:true})
    },
  }), controller.signal)
  await entered.promise
  controller.abort(new Error('cancelled'))
  try {
    await assert.rejects(work, /cancelled/)
    assert.deepEqual(calls, [1])
  } finally {
    hold.resolve()
    await work.catch(() => {})
  }
})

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
