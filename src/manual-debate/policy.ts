import type { DebateContinuation } from '../participants.ts'

export type Boundary = 'continue' | 'ask' | 'discretion' | 'synthesise'
type Vote = Readonly<{ consensus: boolean; stop: boolean }>
export type Response = Readonly<{ turn: string; consensus_reached?: boolean; recommend_stopping?: boolean }>
export type SlotTurn = Readonly<{ slot: number; response: Response }>
export type SealedRound = Readonly<{ number: number; turns: readonly SlotTurn[] }>

export function nextBoundary(round: number, limit: number, mode: DebateContinuation, votes: readonly Vote[]): Boundary {
  if (!Number.isSafeInteger(round) || !Number.isSafeInteger(limit) || round < 1 || round > limit || votes.length !== (round === 1 ? 0 : 3)) {
    throw new Error('Invalid manual round boundary')
  }
  if (round === 1) return limit === 1 ? 'synthesise' : 'continue'
  if (votes.every(v => v.consensus && v.stop)) return 'synthesise'
  if (round < limit) return 'continue'
  return mode === 'ask' && votes.every(v => v.stop) ? 'synthesise' : mode
}

export function sealRound(number: number, received: readonly SlotTurn[]): SealedRound {
  const sorted = [...received].sort((a, b) => a.slot - b.slot)
  if (!Number.isSafeInteger(number) || number < 1 || sorted.length !== 3 || sorted.some(({slot, response}, i) =>
    slot !== i + 1 || typeof response.turn !== 'string' || (number === 1
      ? response.consensus_reached !== undefined || response.recommend_stopping !== undefined
      : typeof response.consensus_reached !== 'boolean' || typeof response.recommend_stopping !== 'boolean'))) {
    throw new Error('Cannot seal an incomplete or invalid manual round')
  }
  return Object.freeze({ number, turns: Object.freeze(sorted.map(({slot, response}) => Object.freeze({slot, response: Object.freeze({...response})}))) })
}

export function peersFor(round: SealedRound, slot: number) {
  if (![1, 2, 3].includes(slot)) throw new Error('Invalid participant slot')
  return {other_participants: round.turns.filter(t => t.slot !== slot).map(t => ({participant_number: t.slot, turn_response: t.response}))}
}
