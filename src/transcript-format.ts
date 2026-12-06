import { renderMarkdown } from "../scripts/render_markdown.mjs"

export class TranscriptError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TranscriptError"
  }
}

export type ParticipantTurn = {
  number: number
  agent: string
  text: string
  consensusReached: boolean | null
  recommendStopping: boolean | null
}

export type DebateRound = {
  number: number
  turns: [ParticipantTurn, ParticipantTurn, ParticipantTurn]
}

export type Transcript = {
  title: string
  date: string
  topic: string
  maximumRounds: number
  roundsCompleted: number
  participants: [[number, string], [number, string], [number, string]]
  consensusReached: string
  rounds: DebateRound[]
  extensionDecisions: string | null
  jsonParsingProblems: string | null
  finalSynthesis: string
}

type Metadata = Map<string, string>
type Section = { heading: string; start: number; end: number }

const TITLE_RE = /^# Debate: (.+)$/u
const METADATA_RE = /^\*\*([^*]+):\*\*\s*(.+)$/u
const TOPIC_METADATA_RE = /^\*\*Topic:\*\*\s*(.*)$/u
const TOPIC_BLOCK_BEGIN_RE = /^<!-- BEGIN TOPIC (\S+) -->$/u
const TOPIC_BLOCK_MARKER_INTENT_RE = /^<!--\s*(?:BEGIN|END) TOPIC(?:\s|-->|$)/u
const ROUND_RE = /^## Round ([1-9][0-9]*)$/u
const PARTICIPANT_RE = /^### Participant ([1-3]) \(([^)]+)\)$/u
const STATUS_RE = /^- \*\*(consensus_reached|recommend_stopping):\*\* (true|false)$/u
const REQUIRED_METADATA = [
  "Date",
  "Topic",
  "Maximum rounds",
  "Rounds completed",
  "Participants",
  "Consensus reached",
] as const
const DATE_ONLY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u
const LEGACY_DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}(?::|-)[0-9]{2}(?::|-)[0-9]{2}Z$/u
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u
const LINE_BREAKS_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/gu

function fail(message: string): never {
  throw new TranscriptError(message)
}

function splitLines(value: string): string[] {
  if (value.length === 0) return []
  const lines = value.split(LINE_BREAKS_RE)
  if (LINE_BREAK_RE.test(value.at(-1) ?? "")) lines.pop()
  return lines
}

function splitLinesKeepingEnds(value: string): string[] {
  if (value.length === 0) return []
  const lines: string[] = []
  let start = 0
  for (const match of value.matchAll(LINE_BREAKS_RE)) {
    const end = (match.index ?? start) + match[0].length
    lines.push(value.slice(start, end))
    start = end
  }
  if (start < value.length) lines.push(value.slice(start))
  return lines
}

function nonempty(text: string, field: string): string {
  const value = text.trim()
  if (!value) fail(`${field} must not be empty`)
  return value
}

function parsePositiveInt(value: string, field: string): number {
  if (!/^[1-9][0-9]*$/u.test(value)) fail(`${field} must be a positive integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) fail(`${field} must be a positive integer`)
  return parsed
}

function parseParticipants(value: string): [[number, string], [number, string], [number, string]] {
  const matches = [...value.matchAll(/Participant ([1-3]) \(([^)]+)\)/gu)]
  if (matches.length !== 3 || matches.map((match) => Number(match[1])).some((number, index) => number !== index + 1)) {
    fail("Participants metadata must list Participants 1, 2, and 3")
  }
  const parsed = matches.map((match) => [Number(match[1]), match[2]] as [number, string])
  const expected = parsed.map(([number, agent]) => `Participant ${number} (${agent})`).join(", ")
  if (value !== expected) fail("Participants metadata has invalid text")
  return parsed as [[number, string], [number, string], [number, string]]
}

function startsSection(lines: string[], index: number): boolean {
  if (lines[index] !== "---") return false
  let heading = index + 1
  while (heading < lines.length && !lines[heading].trim()) heading++
  return heading < lines.length && lines[heading].startsWith("## ")
}

function hasTopicBlockMarkerIntent(line: string): boolean {
  return TOPIC_BLOCK_MARKER_INTENT_RE.test(line.trim())
}

function parseTopic(lines: string[], index: number, inlineValue: string): [string, number] {
  let beginMatch = TOPIC_BLOCK_BEGIN_RE.exec(inlineValue)
  let topicStart = index + 1
  if (beginMatch === null && inlineValue === "") {
    let markerIndex = topicStart
    while (markerIndex < lines.length && !lines[markerIndex].trim()) markerIndex++
    if (markerIndex < lines.length) {
      beginMatch = TOPIC_BLOCK_BEGIN_RE.exec(lines[markerIndex])
      if (beginMatch !== null) topicStart = markerIndex + 1
    }
  }

  if (beginMatch !== null) {
    const endMarker = `<!-- END TOPIC ${beginMatch[1]} -->`
    let topicEnd = topicStart
    while (topicEnd < lines.length) {
      if (lines[topicEnd] === endMarker) {
        const topic = lines.slice(topicStart, topicEnd).join("\n")
        if (!topic.trim()) fail("Topic must not be empty")
        return [topic, topicEnd + 1]
      }
      if (hasTopicBlockMarkerIntent(lines[topicEnd])) {
        fail("Topic block contains a malformed or mismatched marker")
      }
      topicEnd++
    }
    fail("Topic block is missing its matching end marker")
  }

  if (hasTopicBlockMarkerIntent(inlineValue)) fail("Topic block begin marker is malformed")

  const topicLines = [inlineValue]
  index++
  while (index < lines.length) {
    if (startsSection(lines, index) || METADATA_RE.test(lines[index])) break
    if (hasTopicBlockMarkerIntent(lines[index])) fail("Topic block marker has no valid begin marker")
    topicLines.push(lines[index])
    index++
  }
  return [nonempty(topicLines.join("\n"), "Topic"), index]
}

function parseMetadata(lines: string[]): [Metadata, number] {
  const metadata: Metadata = new Map()
  let index = 1
  while (index < lines.length && !startsSection(lines, index)) {
    const topicMatch = TOPIC_METADATA_RE.exec(lines[index])
    if (topicMatch !== null) {
      if (metadata.has("Topic")) fail("Duplicate metadata: Topic")
      const [topic, nextIndex] = parseTopic(lines, index, topicMatch[1])
      metadata.set("Topic", topic)
      index = nextIndex
      continue
    }
    const match = METADATA_RE.exec(lines[index])
    if (match !== null) {
      const field = match[1]
      if (field === "Date" && metadata.has(field)) fail(`Duplicate metadata: ${field}`)
      metadata.set(field, match[2].trim())
    }
    index++
  }
  for (const field of REQUIRED_METADATA) {
    if (!metadata.has(field)) fail(`Missing required metadata: ${field}`)
  }
  return [metadata, index]
}

function sections(lines: string[]): Section[] {
  const headings: Array<{ heading: string; start: number }> = []
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line.startsWith("## ")) continue
    let previous = index - 1
    while (previous >= 0 && !lines[previous].trim()) previous--
    if (previous >= 0 && lines[previous] === "---") headings.push({ heading: line, start: index })
  }
  if (headings.length === 0) fail("Transcript has no round or synthesis sections")
  return headings.map((item, index) => ({
    ...item,
    end: index + 1 < headings.length ? headings[index + 1].start : lines.length,
  }))
}

function withoutTrailingSeparator(lines: string[]): string[] {
  const body = [...lines]
  while (body.length && !body.at(-1)!.trim()) body.pop()
  if (body.length && body.at(-1) === "---") {
    body.pop()
    while (body.length && !body.at(-1)!.trim()) body.pop()
  }
  return body
}

function parseTurn(number: number, agent: string, roundNumber: number, originalBody: string[]): ParticipantTurn {
  const body = [...originalBody]
  while (body.length && !body[0].trim()) body.shift()
  const statuses = new Map<string, boolean>()
  while (body.length) {
    const match = STATUS_RE.exec(body[0])
    if (match === null) break
    statuses.set(match[1], match[2] === "true")
    body.shift()
  }
  while (body.length && !body[0].trim()) body.shift()
  const text = nonempty(body.join("\n"), `Participant ${number} round ${roundNumber} turn`)
  let consensusReached: boolean | null
  let recommendStopping: boolean | null
  if (roundNumber === 1) {
    if (statuses.size) fail("Round 1 must not contain consensus status fields")
    consensusReached = null
    recommendStopping = null
  } else {
    for (const field of ["consensus_reached", "recommend_stopping"]) {
      if (!statuses.has(field)) fail(`Participant ${number} round ${roundNumber} is missing ${field}`)
    }
    consensusReached = statuses.get("consensus_reached")!
    recommendStopping = statuses.get("recommend_stopping")!
  }
  return { number, agent, text, consensusReached, recommendStopping }
}

function parseRound(roundNumber: number, lines: string[]): DebateRound {
  const participantHeadings = lines.flatMap((line, index) => {
    const match = PARTICIPANT_RE.exec(line)
    return match === null ? [] : [{ index, match }]
  })
  if (participantHeadings.length !== 3) fail(`Round ${roundNumber} must contain exactly three participants`)
  const turns = participantHeadings.map(({ index, match }, offset) => {
    const number = Number(match[1])
    if (number !== offset + 1) fail(`Round ${roundNumber} participant headings must be ordered 1, 2, 3`)
    const end = participantHeadings[offset + 1]?.index ?? lines.length
    return parseTurn(number, match[2], roundNumber, lines.slice(index + 1, end))
  })
  return { number: roundNumber, turns: turns as DebateRound["turns"] }
}

/** Opt-in framing leaves legacy Markdown untouched. Mask verbatim blocks before
 * interpreting headings, status lines and metadata, then restore only bodies. */
function unframe(markdown: string) {
  const token = /^# Debate: [^\r\n]+\n<!-- debate-content-v1: ([a-f0-9]{32}) -->\n/u.exec(markdown)?.[1]
  const bodies = new Map<string,string>()
  if (token) {
    const pattern = new RegExp(`^<!-- BEGIN CONTENT ${token} -->\\n([\\s\\S]*?)\\n<!-- END CONTENT ${token} -->$`, 'gmu')
    markdown = markdown.replace(pattern, (_match, text: string) => {
      if (!text.trim()) fail('Empty framed content')
      const key = `debate-content:${token}:${bodies.size}`; bodies.set(key,text); return key
    })
  }
  return {markdown,bodies}
}

export function parseTranscript(markdown: string, options: { dateOnly?: boolean; expectedDate?: string } = {}): Transcript {
  const frame = unframe(markdown)
  const result = parseStructure(frame.markdown, options)
  function restore(text: string) {
    const value = frame.bodies.get(text); if (value === undefined) return text
    frame.bodies.delete(text); return value
  }
  result.topic = restore(result.topic)
  for (const round of result.rounds) for (const turn of round.turns) turn.text = restore(turn.text)
  if (result.extensionDecisions !== null) result.extensionDecisions = restore(result.extensionDecisions)
  if (result.jsonParsingProblems !== null) result.jsonParsingProblems = restore(result.jsonParsingProblems)
  result.finalSynthesis = restore(result.finalSynthesis)
  if (frame.bodies.size) fail('Misplaced framed content')
  return result
}

function parseStructure(
  markdown: string,
  options: { dateOnly?: boolean; expectedDate?: string } = {},
): Transcript {
  let lines = splitLines(markdown)
  if (lines.length === 0) fail("Transcript is empty")
  const titleMatch = TITLE_RE.exec(lines[0])
  if (titleMatch === null) fail("Transcript must start with '# Debate: <title>'")

  const [metadata, metadataEnd] = parseMetadata(lines)
  lines = lines.slice(metadataEnd)
  const sectionList = sections(lines)
  const maximumRounds = parsePositiveInt(metadata.get("Maximum rounds")!, "Maximum rounds")
  const roundsCompleted = parsePositiveInt(metadata.get("Rounds completed")!, "Rounds completed")
  const rounds: DebateRound[] = []
  const optional = new Map<string, string>()
  let finalSynthesis: string | undefined
  let seenNonRound = false

  for (const [sectionIndex, section] of sectionList.entries()) {
    const roundMatch = ROUND_RE.exec(section.heading)
    let body = lines.slice(section.start + 1, section.end)
    if (sectionIndex < sectionList.length - 1) body = withoutTrailingSeparator(body)
    if (roundMatch !== null) {
      if (seenNonRound) fail("Round sections must precede optional and synthesis sections")
      rounds.push(parseRound(Number(roundMatch[1]), body))
    } else if (section.heading === "## Extension Decisions" || section.heading === "## JSON Parsing Problems") {
      seenNonRound = true
      if (optional.has(section.heading)) {
        fail(`Transcript contains multiple ${section.heading.slice(3)} sections`)
      }
      optional.set(section.heading, nonempty(body.join("\n"), section.heading.slice(3)))
    } else if (section.heading === "## Final Synthesis") {
      seenNonRound = true
      if (finalSynthesis !== undefined) fail("Transcript contains multiple Final Synthesis sections")
      if (sectionIndex !== sectionList.length - 1) fail("Final Synthesis must be the last section")
      finalSynthesis = nonempty(body.join("\n"), "Final Synthesis")
    } else {
      fail(`Unsupported level-two section: ${section.heading}`)
    }
  }

  if (rounds.some((round, index) => round.number !== index + 1)) {
    fail("Transcript round headings must be contiguous from 1")
  }
  if (rounds.length !== roundsCompleted) fail("Rounds completed metadata does not match round sections")
  if (finalSynthesis === undefined) fail("Missing Final Synthesis section")

  const date = metadata.get("Date")
  const dateIsValid = date !== undefined && (options.dateOnly
    ? DATE_ONLY_RE.test(date)
    : DATE_ONLY_RE.test(date) && !date.includes("T") || LEGACY_DATE_RE.test(date))
  if (!dateIsValid) {
    fail(options.dateOnly
      ? "Date must be a UTC YYYY-MM-DD value"
      : "Date must be a UTC YYYY-MM-DD value or legacy timestamp")
  }
  if (options.expectedDate !== undefined && date !== options.expectedDate) {
    fail(`Date must equal expected UTC date ${options.expectedDate}`)
  }

  const participants = parseParticipants(metadata.get("Participants")!)
  for (const round of rounds) {
    if (round.turns.some((turn, index) => {
      const [number, agent] = participants[index]
      return turn.number !== number || turn.agent !== agent
    })) fail(`Round ${round.number} participants do not match metadata`)
  }

  return {
    title: nonempty(titleMatch[1], "Title"),
    date,
    topic: metadata.get("Topic")!,
    maximumRounds,
    roundsCompleted,
    participants,
    consensusReached: metadata.get("Consensus reached")!,
    rounds,
    extensionDecisions: optional.get("## Extension Decisions") ?? null,
    jsonParsingProblems: optional.get("## JSON Parsing Problems") ?? null,
    finalSynthesis,
  }
}

export function validatePlaceholder(markdown: string): void {
  const placeholderLine = "**Date:** <timestamp>"
  const masked = unframe(markdown).markdown
  const lines = splitLinesKeepingEnds(masked)
  const metadataLines = lines.map((line) => line.replace(/[\r\n]+$/u, ""))
  const [metadata, metadataEnd] = parseMetadata(metadataLines)
  const occurrences = masked.split(placeholderLine).length - 1
  if (metadata.get("Date") !== "<timestamp>" || occurrences !== 1) {
    fail("Markdown must contain exactly one canonical top-level Date placeholder")
  }
  if (metadataLines.slice(metadataEnd).some((line) => line === placeholderLine)) {
    fail("Markdown must contain exactly one canonical top-level Date placeholder")
  }
  const lineIndex = metadataLines.findIndex((line, index) => index < metadataEnd && line === placeholderLine)
  if (lineIndex < 0) fail("Markdown must contain exactly one canonical top-level Date placeholder")
  const line = lines[lineIndex]
  const lineEnding = line.slice(line.replace(/[\r\n]+$/u, "").length)
  lines[lineIndex] = `**Date:** 2000-01-01${lineEnding}`
  parseTranscript(markdown.replace(placeholderLine,'**Date:** 2000-01-01'), { dateOnly: true, expectedDate: "2000-01-01" })
}

export function validateDated(markdown: string, date: string): void {
  parseTranscript(markdown, { dateOnly: true, expectedDate: date })
}

const AGENT_LABELS: Readonly<Record<string, string>> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  glm: "GLM",
  kimi: "Kimi",
  qwen: "Qwen",
}

function agentLabel(agent: string): string {
  const suffix = agent.startsWith("debate-") ? agent.slice("debate-".length) : agent
  const title = suffix.replaceAll("-", " ").toLowerCase()
    .replace(/(^|[^a-z0-9])([a-z])/gu, (_match, prefix: string, letter: string) => `${prefix}${letter.toUpperCase()}`)
  return AGENT_LABELS[suffix] ?? title
}

function escaped(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#x27;")
}

function renderContent(transcript: Transcript): {
  rounds: [string, string, string][]
  extensionDecisions: string | null
  jsonParsingProblems: string | null
  finalSynthesis: string
} {
  const sourceItems = transcript.rounds.flatMap((round) => round.turns.map((turn) => turn.text))
  if (transcript.extensionDecisions !== null) sourceItems.push(transcript.extensionDecisions)
  if (transcript.jsonParsingProblems !== null) sourceItems.push(transcript.jsonParsingProblems)
  sourceItems.push(transcript.finalSynthesis)
  let rendered: string[]
  try {
    rendered = sourceItems.map((item) => renderMarkdown(item))
  } catch (error) {
    fail(`Markdown renderer failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  let index = 0
  const rounds = transcript.rounds.map(() => [rendered[index++], rendered[index++], rendered[index++]] as [string, string, string])
  const extensionDecisions = transcript.extensionDecisions === null ? null : rendered[index++]
  const jsonParsingProblems = transcript.jsonParsingProblems === null ? null : rendered[index++]
  return { rounds, extensionDecisions, jsonParsingProblems, finalSynthesis: rendered[index] }
}

function badge(label: string, value: boolean): string {
  const cssClass = value ? "badge-ok" : "badge-no"
  const state = value ? "Yes" : "No"
  return `<span class="${cssClass}">${label}: ${state}</span>`
}

function roundRows(round: DebateRound, renderedTurns: [string, string, string]): string {
  if (round.number === 1) {
    const cells = renderedTurns.map((turnHtml) => `<td><div class="markdown-body">${turnHtml}</div></td>`).join("")
    return `<tr class="turn-row"><th scope="row">1</th>${cells}</tr>`
  }
  const statusCells = round.turns.map((turn) => "<td>"
    + badge("Consensus", turn.consensusReached ?? false)
    + " "
    + badge("Stop", turn.recommendStopping ?? false)
    + "</td>").join("")
  const turnCells = renderedTurns.map((turnHtml) => `<td><div class="markdown-body">${turnHtml}</div></td>`).join("")
  return `<tr class="turn-row"><th scope="row" rowspan="2">${round.number}</th>${turnCells}</tr><tr class="status-row">${statusCells}</tr>`
}

function optionalSection(title: string, value: string | null): string {
  if (value === null) return ""
  return `<section class="detail-section"><h2>${title}</h2><div class="markdown-body">${value}</div></section>`
}

export function renderTranscript(markdown: string): string {
  return renderPage(parseTranscript(markdown), false)
}

export function renderRoundPreview(topic: string, names: readonly string[], rounds: DebateRound[]): string {
  if (names.length !== 3 || !rounds.length) fail('Incomplete preview')
  return renderPage({title:topic, topic, date:'', maximumRounds:0, roundsCompleted:rounds.length,
    participants:names.map((name,i)=>[i+1,name]) as Transcript['participants'], consensusReached:'', rounds,
    extensionDecisions:null,jsonParsingProblems:null,finalSynthesis:''}, true)
}

function renderPage(transcript: Transcript, preview: boolean): string {
  const content = renderContent(transcript)
  const headers = transcript.participants.map(([number, agent]) => `<th>Participant ${number}<span class="agent-name">${escaped(agentLabel(agent))}</span></th>`).join("")
  const rows = transcript.rounds.map((round, index) => roundRows(round, content.rounds[index])).join("")
  const metadata = `<dt>Date</dt><dd>${escaped(transcript.date)}</dd>`
    + `<dt>Maximum rounds</dt><dd>${transcript.maximumRounds}</dd>`
    + `<dt>Rounds completed</dt><dd>${transcript.roundsCompleted}</dd>`
    + `<dt>Consensus reached</dt><dd>${escaped(transcript.consensusReached)}</dd>`
  const extensions = optionalSection("Extension Decisions", content.extensionDecisions)
  const problems = optionalSection("JSON Parsing Problems", content.jsonParsingProblems)
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Debate: ${escaped(transcript.title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: #1b1e21; color: #dee2e6; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.5; }
  h1 { margin-top: 0; padding-bottom: 8px; border-bottom: 2px solid #495057; font-size: 1.5rem; }
  h2 { margin-top: 1.5rem; font-size: 1.25rem; }
  .metadata, .detail-section, .summary-section { margin: 12px 0; padding: 12px 16px; border: 1px solid #495057; border-radius: 6px; background: #212529; }
  .metadata dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0; }
  .metadata dt { font-weight: 600; }
  .metadata dd { margin: 0; }
  .topic-box { margin: 12px 0; padding: 12px 16px; border: 1px solid #997404; border-radius: 6px; background: #332701; white-space: pre-wrap; }
  .debate-table { width: 100%; table-layout: fixed; border-collapse: collapse; margin: 16px 0; }
  .round-column { width: 3rem; }
  .participant-column { width: calc((100% - 3rem) / 3); }
  .debate-table > thead > tr > th, .debate-table > tbody > tr > th, .debate-table > tbody > tr > td { border: 1px solid #495057; padding: 10px 12px; vertical-align: top; }
  .debate-table > thead > tr > th, .debate-table > tbody > tr > th { background: #343a40; color: #fff; text-align: center; font-size: 0.85rem; }
  .debate-table > tbody > tr > td { background: #212529; font-size: 0.85rem; }
  .agent-name { display: block; color: #adb5bd; font-size: 0.75rem; font-weight: 400; }
  .debate-table .status-row > td { background: #2b3035; text-align: center; }
  .markdown-body { overflow-wrap: anywhere; }
  .markdown-body > :first-child { margin-top: 0; }
  .markdown-body > :last-child { margin-bottom: 0; }
  .markdown-body pre { overflow-x: auto; padding: 10px; border-radius: 4px; background: #16191c; }
  .markdown-body code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .markdown-body :not(pre) > code { padding: 1px 4px; border-radius: 3px; background: #343a40; }
  .markdown-body a { color: #6ea8fe; }
  .markdown-body table { width: 100%; border-collapse: collapse; margin: 8px 0; }
  .markdown-body th, .markdown-body td { border: 1px solid #495057; padding: 6px 8px; text-align: left; }
  .badge-ok, .badge-no { display: inline-block; padding: 1px 6px; border-radius: 3px; color: #fff; font-size: 0.75rem; font-weight: 600; }
  .badge-ok { background: #198754; }
  .badge-no { background: #dc3545; }
  .summary-section { padding: 16px; }
  .summary-section h2, .detail-section h2 { margin-top: 0; }
</style>
</head>
<body>
<h1>Debate: ${escaped(transcript.title)}</h1>
${preview ? `<section class="metadata"><strong>In progress</strong> · ${transcript.roundsCompleted} completed round(s)</section>` : `<section class="metadata"><dl>${metadata}</dl></section>`}
<div class="topic-box"><strong>Topic:</strong> ${escaped(transcript.topic)}</div>
<h2>Debate Rounds</h2>
<table class="debate-table">
<colgroup><col class="round-column"><col class="participant-column"><col class="participant-column"><col class="participant-column"></colgroup>
<thead><tr><th>Rd</th>${headers}</tr></thead>
<tbody>${rows}</tbody>
</table>
${extensions}${problems}
${preview ? '' : `<section class="summary-section"><h2>Final Synthesis</h2><div class="markdown-body">${content.finalSynthesis}</div></section>`}
</body>
</html>
`
}
