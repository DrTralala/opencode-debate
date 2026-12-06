import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, open, readFile, readdir, readlink, stat, unlink, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Owner } from '../auto-debate/types.ts'
import type { RoundRequest } from './manager.ts'

type JournalEntry = Readonly<{ kind: string; [k: string]: unknown }>
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const fdPath = (h: FileHandle, name: string) => `/proc/self/fd/${h.fd}/${name}`
const digest = (parts: readonly string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const exists = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'EEXIST'
const missing = (e: unknown) => e instanceof Error && 'code' in e && e.code === 'ENOENT'
const ownerKey=(project:string,owner:Owner)=>digest(['manual-v1',project,resolve(owner.directory),owner.agent,owner.sessionID])
const boot=()=>readFile('/proc/sys/kernel/random/boot_id','utf8').then(s=>s.trim())

async function readEntry(dir:FileHandle,name:string):Promise<JournalEntry>{
  const file=await open(fdPath(dir,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const st=await file.stat()
    if(!st.isFile()||(st.mode&0o7777)!==0o600||st.uid!==process.getuid?.())throw new Error('Invalid manual debate entry')
    const entry=JSON.parse(await file.readFile('utf8'))
    if(!entry||typeof entry.kind!=='string')throw new Error('Invalid manual debate entry')
    return entry
  }finally{await file.close()}
}

async function readEntries(dir:FileHandle){
  const entries:JournalEntry[]=[]
  for(const name of (await readdir(fdPath(dir,'.'))).filter(n=>n.endsWith('.json')).sort()){
    if(name!==String(entries.length).padStart(12,'0')+'.json')throw new Error('Incomplete manual debate journal')
    entries.push(await readEntry(dir,name))
  }
  return entries
}

async function ensurePrivate(parent: FileHandle, name: string) {
  const path = fdPath(parent, name)
  let fresh = true
  try { await mkdir(path, {mode:0o700}); await parent.sync() } catch (e) { if (!exists(e)) throw e; fresh = false }
  const handle = await open(path, flags)
  try {
    const stat = await handle.stat()
    if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700) throw new Error('Manual debate directory is not private')
    return {handle, fresh}
  } catch (e) { await handle.close(); throw e }
}

/** The caller supplies the host's existing private state root. Capability to
 * write a job is granted by exclusive directory creation, never by recovery. */
export async function openManualJournal(root: string, project: string, owner: Owner, messageID: string, request: RoundRequest & {participants: readonly string[]}) {
  const key = ownerKey(project,owner)
  const id = digest([key,messageID]); const directory = join(root,'manual-debates',key,id)
  let handle = await open(resolve(root), flags)
  let fresh = false
  try {
    for (const name of ['manual-debates',key,id]) {
      const child = await ensurePrivate(handle,name); await handle.close(); handle = child.handle; fresh = child.fresh
    }
  } catch (e) { await handle.close(); throw e }
  let next = 0, closed = false, tail = Promise.resolve()
  function append(entry: JournalEntry) {
    if (!fresh || closed) return Promise.reject(new Error('Manual journal is read-only'))
    const json = JSON.stringify(entry)
    return tail = tail.then(async () => {
      const name = String(next++).padStart(12,'0') + '.json'; const tmp = fdPath(handle, randomUUID()+'.tmp')
      const file = await open(tmp, 'wx', 0o600)
      try {
        try { await file.writeFile(json); await file.sync() } finally { await file.close() }
        await link(tmp,fdPath(handle,name))
      } finally { await unlink(tmp) }
      await handle.sync()
    })
  }
  async function read() {
    const entries=await readEntries(handle)
    const first = entries[0]
    if (first?.kind !== 'accepted' || first.id !== id || first.messageID !== messageID || first.key !== key) throw new Error('Unverified manual debate acceptance')
    return entries
  }
  let lease:FileHandle|undefined
  try {
    if (fresh) {
      // Pin an anonymous inode for the entire writer lifetime. A PID alone is
      // insufficient: it can be reused, or two plugin instances can share it.
      const p=fdPath(handle,randomUUID()+'.tmp');lease=await open(p,'wx',0o600);await unlink(p)
      const st=await lease.stat({bigint:true})
      await append({kind:'accepted',id,key,messageID,owner,project,request,writer:{boot:await boot(),namespace:await readlink('/proc/self/ns/pid'),pid:process.pid,fd:lease.fd,dev:String(st.dev),ino:String(st.ino)}})
    }
    else await read()
  } catch (e) { await lease?.close();await handle.close(); throw e }
  return {id, directory, created:fresh, append, read, async close() { closed = true; try {await tail} finally {await handle.close();await lease?.close()} }}
}

export type RecoveredJob={id:string;directory:string;state:'interrupted'|'notification-pending'|'delivery-unconfirmed';turnCount:number;lastPhase:string;markdownPath?:string;htmlPath?:string;reason?:string}

async function writerGone(value:unknown){
  const w=value as Record<string,unknown>|undefined
  if(!w||typeof w.boot!=='string'||typeof w.namespace!=='string'||!Number.isSafeInteger(w.pid)||!Number.isSafeInteger(w.fd)||typeof w.dev!=='string'||typeof w.ino!=='string')return false
  // An unfamiliar namespace/boot is not proof of death (shared mounts).
  if(w.boot!==await boot() || w.namespace!==await readlink('/proc/self/ns/pid'))return false
  try{const s=await stat(`/proc/${w.pid}/fd/${w.fd}`,{bigint:true});return String(s.dev)!==w.dev || String(s.ino)!==w.ino}
  catch(e){return missing(e)}
}

async function openPrivate(parent:FileHandle,name:string){
  const h=await open(fdPath(parent,name),flags)
  try{const s=await h.stat();if(s.uid!==process.getuid?.()||(s.mode&0o7777)!==0o700)throw new Error('Manual debate directory is not private');return h}
  catch(e){await h.close();throw e}
}

/** Read only; never claim a journal or act on a pending external operation. */
export async function recoverManualJournals(root:string,project:string,owner:Owner):Promise<RecoveredJob[]>{
  const key=ownerKey(project,owner), snapshots:RecoveredJob[]=[]
  let dir=await open(root,flags)
  try{
    for(const name of ['manual-debates',key]){
      let child:FileHandle
      try{child=await openPrivate(dir,name)}catch(e){if(missing(e))return [];throw e}
      await dir.close();dir=child
    }
    for(const id of (await readdir(fdPath(dir,'.'))).filter(n=>/^[a-f0-9]{64}$/.test(n)).sort()){
      const job=await openPrivate(dir,id)
      try{
        let first:JournalEntry
        try{first=await readEntry(job,'000000000000.json')}catch(e){if(missing(e))continue;throw e}
        const o=first.owner as Owner|undefined
        if(first.kind!=='accepted'||first.key!==key||first.project!==project||first.id!==id||typeof first.messageID!=='string'||digest([key,first.messageID])!==id||!o||o.directory!==owner.directory||o.agent!==owner.agent||o.sessionID!==owner.sessionID)throw new Error('Unverified manual recovery owner')
        if(!await writerGone(first.writer))continue
        const entries=await readEntries(job)
        if(entries.some(e=>e.kind==='delivered' && e.id===id))continue
        const outcome=entries.findLast(e=>e.kind==='outcome')?.value as Record<string,unknown>|undefined
        snapshots.push({id,directory:join(root,'manual-debates',key,id),state:entries.some(e=>e.kind==='delivery-intent')?'delivery-unconfirmed':outcome?'notification-pending':'interrupted',turnCount:entries.filter(e=>e.kind==='turn').length,lastPhase:entries.at(-1)!.kind,
          ...(typeof outcome?.markdownPath==='string'?{markdownPath:outcome.markdownPath}:{}),...(typeof outcome?.htmlPath==='string'?{htmlPath:outcome.htmlPath}:{}),...(typeof outcome?.reason==='string'?{reason:outcome.reason}:{})})
      }finally{await job.close()}
    }
  }finally{await dir.close()}
  return snapshots
}
