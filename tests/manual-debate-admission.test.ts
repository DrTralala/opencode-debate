import assert from 'node:assert/strict'
import test from 'node:test'
import { DEBATE_REGISTRY } from '../src/participants.ts'
import * as manual from '../src/debate.ts'

test('admission uses the native command message, not a topic or token supplied by a model', async () => {
  assert.equal(typeof manual.createManualAdmission, 'function')
  const gate = manual.createManualAdmission(DEBATE_REGISTRY)
  const owner = {sessionID:'root', agent:'build', directory:'/project'}
  const prepare = () => gate.prepare(owner.sessionID, '--rounds 2 The same topic')
  const first = prepare(), second = prepare()
  assert.notEqual(first, second)
  assert.equal(gate.bind('foreign','wrong-message',first),false)
  const boundOne=gate.bind('root','cmd-one',first)
  assert.ok(boundOne)
  assert.equal(boundOne.topic,'The same topic')
  assert.equal(gate.bind('root','cmd-one',first),false)
  assert.equal(gate.bind('root','copied-message',first),false)
  const boundTwo=gate.bind('root','cmd-two',second)
  assert.ok(boundTwo)
  assert.equal(boundTwo.topic,'The same topic')
  assert.throws(()=>gate.take('root','copied-message'),/No pending/)
  assert.throws(()=>gate.take('foreign','cmd-one'),/No pending/)
  const one = gate.take('root','cmd-one')
  assert.equal(one.topic,'The same topic'); assert.equal(one.limit,2)
  assert.deepEqual(one.participants.map(p=>p.agent), DEBATE_REGISTRY.sets[DEBATE_REGISTRY.defaultSet])
  assert.throws(()=>gate.take('root','cmd-one'),/No pending/)
  assert.equal(gate.take('root','cmd-two').topic,one.topic)
})

test('invalid commands grant no admission; parent teardown revokes bound and unbound commands', () => {
  assert.equal(typeof manual.createManualAdmission, 'function')
  const gate = manual.createManualAdmission(DEBATE_REGISTRY)
  for (const args of ['--rounds 0 invalid','']) assert.equal(gate.bind('root','message',gate.prepare('root',args)),false)
  const pending = gate.prepare('root','pending'), bound = gate.prepare('root','bound')
  const boundRequest=gate.bind('root','bound-message',bound)
  assert.ok(boundRequest)
  assert.equal(boundRequest.topic,'bound')
  gate.forget('root')
  assert.equal(gate.bind('root','pending-message',pending),false)
  assert.throws(()=>gate.take('root','bound-message'),/No pending/)
})
