import { Worker } from 'node:worker_threads'
import { constants } from 'node:fs'
import { open, link, rename, unlink, lstat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SealedRound } from './policy.ts'

export type PreviewMeta = {topic: string; participants: readonly string[]}

/** Render off the host thread. Keep file handles for the job directory and
 * last published inode so a moved job never redirects subsequent writes. */
export async function createPreview(directory: string, meta: PreviewMeta, report: (error?: string) => void) {
  const dir = await open(directory, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW)
  const st = await dir.stat({bigint:true}); if ((st.mode & 0o7777n) !== 0o700n || st.uid !== BigInt(process.getuid!())) {
    await dir.close(); throw new Error('Preview requires a private job directory')
  }
  const path = join(directory,'preview.html'); const owned = `/proc/self/fd/${dir.fd}`; const target = join(owned,'preview.html')
  let last: FileHandle | undefined, closed = false, failed = false, active = false, revision = 0
  let pending: readonly SealedRound[] | undefined
  let writing: Promise<void> = Promise.resolve()
  // The host may run this module as TypeScript or transpile the installed
  // plugin to JavaScript. Start the sibling from that same module tree.
  const entry = new URL(import.meta.url.endsWith('.js') ? './preview-worker.js' : './preview-worker.ts', import.meta.url)
  let worker: Worker
  try { worker = new Worker(entry, {workerData:meta}) } catch (error) { await dir.close(); throw error }
  function send() {
    if (!pending || active || failed || closed) return
    active = true; const rounds = pending; pending = undefined; worker.postMessage(rounds)
  }
  function failure(e: unknown) { if (!failed && !closed) report(e instanceof Error ? e.message : String(e)); failed = true }
  worker.on('error', failure)
  worker.on('exit', () => { if (!closed) failure(new Error('Preview worker exited')) })
  worker.on('message', (html: string) => {
    writing = (async () => {
      if (closed || failed) return
      const temporary = join(owned,randomUUID()+'.draft'); const file = await open(temporary,'wx',0o600)
      let renamed = false
      try {
        await file.writeFile(html); await file.sync()
        const live = await lstat(directory,{bigint:true}); if (live.ino !== st.ino || live.dev !== st.dev) throw new Error('Preview directory substituted')
        if (last) {
          const prior = await last.stat({bigint:true}); const dest = await lstat(target,{bigint:true})
          if (prior.ino !== dest.ino || prior.dev !== dest.dev || dest.nlink !== 1n) throw new Error('Preview was substituted')
          if (closed) return
          await rename(temporary,target); renamed = true; await last.close()
        } else {
          if (closed) return
          await link(temporary,target)
        }
        last = file; await dir.sync(); report()
      } finally { if (!renamed) await unlink(temporary); if (last !== file) await file.close() }
    })().catch(failure).finally(()=>{active = false; send()})
  })
  return {path, offer(rounds: readonly SealedRound[]) {
    if (closed || failed || rounds.length <= revision) return
    revision = rounds.length; pending = rounds; send()
  }, async close() {
    closed = true; pending = undefined; await worker.terminate(); await writing; await last?.close(); await dir.close()
  }}
}
