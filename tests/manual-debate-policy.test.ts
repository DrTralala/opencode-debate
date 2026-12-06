import assert from 'node:assert/strict'
import test from 'node:test'
import { nextBoundary, sealRound, peersFor } from '../src/manual-debate/policy.ts'

test('manual decisions retain ask and discretion semantics at every reached limit', () => {
  const yes = { consensus: true, stop: true }
  const stop = { consensus: false, stop: true }
  const more = { consensus: true, stop: false }
  for (const mode of ['ask', 'discretion'] as const) {
    assert.equal(nextBoundary(1, 1, mode, []), 'synthesise')
    assert.equal(nextBoundary(1, 3, mode, []), 'continue')
    assert.equal(nextBoundary(2, 3, mode, [yes, yes, yes]), 'synthesise')
    assert.equal(nextBoundary(2, 3, mode, [yes, stop, yes]), 'continue')
    assert.equal(nextBoundary(2, 3, mode, [yes, more, yes]), 'continue')
    assert.equal(nextBoundary(3, 3, mode, [yes, yes, yes]), 'synthesise')
    for (const limit of [3, 6]) {
      assert.equal(nextBoundary(limit, limit, mode, [yes, yes, more]), mode)
      assert.equal(nextBoundary(limit, limit, mode, [yes, stop, yes]), mode === 'ask' ? 'synthesise' : 'discretion')
    }
  }
  assert.throws(() => nextBoundary(2, 3, 'ask', [yes, yes]))
})

test('seal copies canonical turns in panel order and sends only the latest peers', () => {
  const a = { slot: 1, response: { turn: 'A\n## Round 2', consensus_reached: true, recommend_stopping: false } }
  const b = { slot: 2, response: { turn: 'B', consensus_reached: false, recommend_stopping: false } }
  const c = { slot: 3, response: { turn: 'C', consensus_reached: true, recommend_stopping: true } }
  const sealed = sealRound(2, [c, b, a])
  a.response.turn = 'changed'
  assert.deepEqual(peersFor(sealed, 2), { other_participants: [
    { participant_number: 1, turn_response: { turn: 'A\n## Round 2', consensus_reached: true, recommend_stopping: false } },
    { participant_number: 3, turn_response: c.response },
  ] })
  assert.throws(() => sealRound(2, [a, a, c]))
  assert.throws(() => sealRound(2, [a, b]))
  assert.throws(() => sealRound(1, [a, b, c]))
  assert.throws(() => sealRound(2, [a, b, {slot: 3, response: {turn: 'no votes'}}]))
  const first = sealRound(1, [1, 2, 3].map(slot => ({slot, response: {turn: String(slot)}})))
  assert.deepEqual(peersFor(first, 1).other_participants.map(p => p.turn_response), [{turn: '2'}, {turn: '3'}])
})
