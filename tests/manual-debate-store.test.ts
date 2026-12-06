import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openManualJournal } from '../src/manual-debate/store.ts'

test('command identity deduplicates acceptance, persists slot evidence, isolates roots and refuses a second writer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manual-store-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner = {directory:'/workspace', sessionID:'root', agent:'build'}
  const req = {topic:'topic', limit:2, mode:'ask' as const, token:'tok', participants:['a','b','c']}
  const j = await openManualJournal(dir, 'project', owner, 'msg_one', req)
  t.after(()=>j.close()); assert.equal(j.created,true)
  const second = await openManualJournal(dir,'project', owner,'msg_one',req)
  t.after(()=>second.close()); assert.equal(second.created,false); assert.equal(second.id,j.id)
  await assert.rejects(second.append({kind:'attempt', round:1, slot:1}), /read.only/)
  await Promise.all([j.append({kind:'turn',round:1,slot:1,response:{turn:'one'}}),j.append({kind:'turn',round:1,slot:2,response:{turn:'two'}})])
  const log = await second.read(); assert.deepEqual(log.map(e=>e.kind),['accepted','turn','turn'])
  assert.equal((await stat(j.directory)).mode & 0o777,0o700)
  const other = await openManualJournal(dir,'project',{...owner,sessionID:'other'},'msg_one',req)
  t.after(()=>other.close()); assert.notEqual(other.id,j.id)
})
