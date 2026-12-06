import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPreview } from '../src/manual-debate/preview.ts'
import { sealRound } from '../src/manual-debate/policy.ts'

const first = sealRound(1, [1,2,3].map(slot=>({slot,response:{turn:'**Safe**\n\n<script>bad()</script>'}})))
const second = sealRound(2, [1,2,3].map(slot=>({slot,response:{turn:'second',consensus_reached:true,recommend_stopping:false}})))
test('worker publishes sealed HTML only, sanitises content and refuses to replace a foreign file', async t => {
  const dir = await mkdtemp(join(tmpdir(),'manual-preview-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  let completed = Promise.withResolvers<string | undefined>()
  const queue = await createPreview(dir, {topic:'<unsafe>',participants:['a','b','c']}, err=>completed.resolve(err))
  t.after(()=>queue.close()); queue.offer([first]); assert.equal(await completed.promise,undefined)
  const html = await readFile(queue.path,'utf8'); assert.match(html,/In progress/i); assert.match(html,/<strong>Safe<\/strong>/)
  assert.doesNotMatch(html,/<script>|<unsafe>|Final Synthesis/i); assert.match(html,/&lt;unsafe&gt;/)
  await rename(queue.path,join(dir,'original')); await writeFile(queue.path,'unrelated'); completed = Promise.withResolvers()
  queue.offer([first,second]); assert.match(await completed.promise ?? '',/substituted/); assert.equal(await readFile(queue.path,'utf8'),'unrelated')
})
