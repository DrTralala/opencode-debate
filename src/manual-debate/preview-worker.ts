import { parentPort, workerData } from 'node:worker_threads'
import { renderRoundPreview, type DebateRound } from '../transcript-format.ts'
import type { SealedRound } from './policy.ts'
import type { PreviewMeta } from './preview.ts'

const meta = workerData as PreviewMeta
parentPort!.on('message', (rounds: readonly SealedRound[]) => {
  const formatted = rounds.map(({number,turns}) => ({number, turns: turns.map(({slot,response})=>({
    number:slot, agent:meta.participants[slot-1], text:response.turn, consensusReached:response.consensus_reached ?? null,
    recommendStopping:response.recommend_stopping ?? null,
  })) as DebateRound['turns']}))
  parentPort!.postMessage(renderRoundPreview(meta.topic,meta.participants,formatted))
})
