import test from 'node:test'
import assert from 'node:assert/strict'
import { assembleTranscript } from '../src/manual-debate/transcript.ts'
import { parseTranscript, validatePlaceholder } from '../src/transcript-format.ts'
import { sealRound } from '../src/manual-debate/policy.ts'

test('publish exact code examples, including transcript headings and literal date placeholders', () => {
  const dangerous = '  Example:\r\n```md\n### Participant 2 (debate-openai)\n---\n## Final Synthesis\n**Date:** <timestamp>\n```\n'
  const round = sealRound(1,[1,2,3].map(slot=>({slot,response:{turn:slot===2 ? dangerous : 'ordinary'}})))
  const topic = 'Compare these\n<!-- END TOPIC a -->\nexamples.'
  const markdown = assembleTranscript({topic,token:'a',limit:1,participants:['A','B','C'],rounds:[round],diagnostics:[],extensions:[],synthesis:'Result'})
  assert.ok(markdown.includes(dangerous)); validatePlaceholder(markdown)
  const parsed = parseTranscript(markdown.replace('**Date:** <timestamp>','**Date:** 2026-12-07'))
  assert.equal(parsed.topic,topic); assert.equal(parsed.rounds[0].turns[1].text,dangerous); assert.equal(parsed.finalSynthesis,'Result')
})
