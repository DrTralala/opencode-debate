import { randomUUID } from 'node:crypto'
import { parseTranscript, validatePlaceholder } from '../transcript-format.ts'
import type { SealedRound } from './policy.ts'

type Report = {topic:string; token:string; limit:number; participants:readonly string[]; rounds:readonly SealedRound[]; diagnostics:readonly string[]; extensions:readonly string[]; synthesis:string}

export function assembleTranscript(report: Report) {
  const {topic,limit,participants,rounds,synthesis} = report
  const extensions = report.extensions.join('\n\n'), problems = report.diagnostics.join('\n\n')
  const texts = [topic,extensions,problems,synthesis,...rounds.flatMap(r=>r.turns.map(t=>t.response.turn))]
  const last = rounds.at(-1); if (!last) throw new Error('No complete rounds to publish')
  const votes = last.turns.filter(t=>t.response.consensus_reached).length
  const title = topic.split(/[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/u)[0].trim().slice(0,80).replaceAll('**Date:**','Date:') || 'Manual debate'
  function build(token?: string) {
    const body = (value: string) => token ? `<!-- BEGIN CONTENT ${token} -->\n${value}\n<!-- END CONTENT ${token} -->` : value
    const md = [`# Debate: ${title}${token ? `\n<!-- debate-content-v1: ${token} -->` : ''}`, '**Date:** <timestamp>',
      `**Topic:** <!-- BEGIN TOPIC ${report.token} -->\n${body(topic)}\n<!-- END TOPIC ${report.token} -->`,
      `**Maximum rounds:** ${limit}`, `**Rounds completed:** ${rounds.length}`, `**Participants:** ${participants.map((p,i)=>`Participant ${i+1} (${p})`).join(', ')}`,
      `**Consensus reached:** ${last!.number === 1 ? 'Not evaluated' : `${votes === 3 ? 'Yes' : 'No'} (${votes}/3)`}`]
    for (const r of rounds) {
      md.push('---',`## Round ${r.number}`)
      for (const {slot,response} of r.turns) {
        md.push(`### Participant ${slot} (${participants[slot-1]})`)
        if (r.number > 1) md.push(`- **consensus_reached:** ${response.consensus_reached}\n- **recommend_stopping:** ${response.recommend_stopping}`)
        md.push(body(response.turn))
      }
    }
    if (extensions) md.push('---','## Extension Decisions',body(extensions))
    if (problems) md.push('---','## JSON Parsing Problems',body(problems))
    return md.concat('---','## Final Synthesis',body(synthesis)).join('\n\n')+'\n'
  }
  const plain = build()
  try {
    validatePlaceholder(plain)
    const parsed = parseTranscript(plain.replace('**Date:** <timestamp>','**Date:** 2000-01-01'))
    if (parsed.topic === topic && parsed.finalSynthesis === synthesis && parsed.extensionDecisions === (extensions || null)
      && parsed.jsonParsingProblems === (problems || null) && parsed.rounds.every((r,i)=>r.turns.every((t,j)=> {
        const response = rounds[i].turns[j].response
        return t.text === response.turn && t.consensusReached === (response.consensus_reached ?? null) && t.recommendStopping === (response.recommend_stopping ?? null)
      }))) return plain
  } catch { /* Legacy grammar cannot represent every Markdown body verbatim. */ }
  let token: string
  do { token = randomUUID().replaceAll('-','') } while (texts.some(t=>t.includes(token)))
  const framed = build(token); validatePlaceholder(framed); return framed
}
