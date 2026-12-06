import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"
import {
  TranscriptError,
  parseTranscript,
  renderTranscript,
  validateDated,
  validatePlaceholder,
} from "../src/transcript-format.ts"
import { resolveTranscriptPath } from "../scripts/generate_html.ts"

const VALID_TRANSCRIPT = `# Debate: Escaping and Layout

**Date:** 2026-07-26T08:01:32Z
**Topic:** Compare <alpha> & "beta"
**Maximum rounds:** 3
**Rounds completed:** 2
**Participants:** Participant 1 (debate-kimi), Participant 2 (debate-anthropic), Participant 3 (debate-openai)
**Consensus reached:** No (2/3)

---

## Round 1

### Participant 1 (debate-kimi)

Kimi's first turn.

### Participant 2 (debate-anthropic)

Anthropic first turn.

### Participant 3 (debate-openai)

OpenAI first turn.

---

## Round 2

### Participant 1 (debate-kimi)

- **consensus_reached:** true
- **recommend_stopping:** true

Kimi second turn.

### Participant 2 (debate-anthropic)

- **consensus_reached:** false
- **recommend_stopping:** false

Anthropic second turn.

### Participant 3 (debate-openai)

- **consensus_reached:** true
- **recommend_stopping:** false

OpenAI second turn.

---

## Extension Decisions

The user granted one more round.

---

## JSON Parsing Problems

Participant 2 required one retry.

---

## Final Synthesis

Use <safe> output & preserve quotes.
`

const GENERATOR_PATH = fileURLToPath(new URL("../scripts/generate_html.ts", import.meta.url))

function withProject<T>(operation: (root: string, debates: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "generate-html-test-"))
  const debates = join(root, "docs", "debates")
  mkdirSync(debates, { recursive: true })
  try {
    return operation(root, debates)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("parses complete canonical and legacy transcripts", () => {
  const transcript = parseTranscript(VALID_TRANSCRIPT)
  assert.equal(transcript.title, "Escaping and Layout")
  assert.equal(transcript.maximumRounds, 3)
  assert.equal(transcript.roundsCompleted, 2)
  assert.deepEqual(transcript.participants.map(([, agent]) => agent), [
    "debate-kimi", "debate-anthropic", "debate-openai",
  ])
  assert.equal(transcript.rounds[0].turns[0].consensusReached, null)
  assert.equal(transcript.rounds[1].turns[0].consensusReached, true)
  assert.equal(transcript.rounds[1].turns[1].recommendStopping, false)
  assert.equal(transcript.extensionDecisions, "The user granted one more round.")
  assert.equal(transcript.jsonParsingProblems, "Participant 2 required one retry.")
  assert.equal(transcript.finalSynthesis, "Use <safe> output & preserve quotes.")

  const legacy = VALID_TRANSCRIPT.replace("2026-07-26T08:01:32Z", "2026-07-26T08-01-32Z")
  assert.equal(parseTranscript(legacy).date, "2026-07-26T08-01-32Z")
})

test("validates exactly one canonical top-level date placeholder and an expected date", () => {
  const placeholder = VALID_TRANSCRIPT.replace("2026-07-26T08:01:32Z", "<timestamp>")
  assert.doesNotThrow(() => validatePlaceholder(placeholder))
  assert.doesNotThrow(() => validateDated(
    VALID_TRANSCRIPT.replace("2026-07-26T08:01:32Z", "2026-07-26"),
    "2026-07-26",
  ))
  assert.doesNotThrow(() => validatePlaceholder(placeholder.replace("Kimi's first turn.", "Kimi's first turn mentions <timestamp>.")))
  assert.throws(() => validatePlaceholder(placeholder.replace("**Date:** <timestamp>", "**Date:** <timestamp>\n**Date:** <timestamp>")), TranscriptError)
  assert.throws(() => validatePlaceholder(placeholder.replace("Kimi's first turn.", "**Date:** <timestamp>\n\nKimi's first turn.")), /exactly one canonical top-level Date placeholder/)
  assert.throws(() => validateDated(
    VALID_TRANSCRIPT.replace("2026-07-26T08:01:32Z", "2026-07-26"),
    "2026-07-27",
  ), /expected UTC date/)
})

test("preserves tokenised multiline topic content and rejects malformed topic markers", () => {
  const topic = VALID_TRANSCRIPT.replace(
    '**Topic:** Compare <alpha> & "beta"',
    `**Topic:**
<!-- BEGIN TOPIC abc123 -->
Compare <alpha> & "beta"

---

## Topic heading

**Maximum rounds:** 99
Closing topic line.
<!-- END TOPIC abc123 -->`,
  )
  assert.equal(parseTranscript(topic).topic, 'Compare <alpha> & "beta"\n\n---\n\n## Topic heading\n\n**Maximum rounds:** 99\nClosing topic line.')

  const separated = VALID_TRANSCRIPT.replace(
    '**Topic:** Compare <alpha> & "beta"',
    "**Topic:**\n\n<!-- BEGIN TOPIC separated -->\n  <alpha>  \n\n<!-- END TOPIC separated -->",
  )
  assert.equal(parseTranscript(separated).topic, "  <alpha>  \n")

  const inlineMultiline = VALID_TRANSCRIPT.replace(
    '**Topic:** Compare <alpha> & "beta"',
    '**Topic:** Compare <alpha> & "beta"\n\nSecond topic paragraph.',
  )
  assert.equal(parseTranscript(inlineMultiline).topic, 'Compare <alpha> & "beta"\n\nSecond topic paragraph.')

  const malformed = VALID_TRANSCRIPT.replace(
    '**Topic:** Compare <alpha> & "beta"',
    "**Topic:** <!-- BEGIN TOPIC abc123 -->\nMismatched\n<!-- END TOPIC xyz789 -->",
  )
  assert.throws(() => parseTranscript(malformed), /Topic block/)
})

test("rejects invalid metadata, round ordering, statuses and unsupported sections", () => {
  assert.throws(() => parseTranscript(VALID_TRANSCRIPT.replace("**Maximum rounds:** 3\n", "")), /Missing required metadata: Maximum rounds/)
  assert.throws(() => parseTranscript(VALID_TRANSCRIPT.replace("## Round 2", "## Round 3")), /round headings/)
  assert.throws(() => parseTranscript(VALID_TRANSCRIPT.replace("- **consensus_reached:** true\n", "")), /missing consensus_reached/)
  assert.throws(() => parseTranscript(VALID_TRANSCRIPT.replace("## Final Synthesis", "## Unsupported\n\nUnexpected content.\n\n---\n\n## Final Synthesis")), /Unsupported level-two section/)
})

test("renders escaped metadata, sanitised Markdown, exact layout CSS and status rows", () => {
  const source = VALID_TRANSCRIPT
    .replace("Kimi's first turn.", "**Kimi** first turn.")
    .replace("The user granted one more round.", "- Granted **one** round")
    .replace("Participant 2 required one retry.", "`Participant 2` required one retry.")
    .replace("Anthropic first turn.", '<script>alert(1)</script>\n\n[bad](javascript:alert(2))')
  const html = renderTranscript(source)

  assert.match(html, /<title>Debate: Escaping and Layout<\/title>/)
  assert.match(html, /Compare &lt;alpha&gt; &amp; &quot;beta&quot;/)
  assert.match(html, /<strong>Kimi<\/strong> first turn\./)
  assert.match(html, /<li>Granted <strong>one<\/strong> round<\/li>/)
  assert.match(html, /<code>Participant 2<\/code> required one retry\./)
  assert.doesNotMatch(html, /<script|javascript:/)
  assert.equal(html.match(/<table/g)?.length, 1)
  assert.match(html, /<col class="round-column">/)
  assert.equal(html.match(/<col class="participant-column">/g)?.length, 3)
  assert.match(html, /\.round-column \{ width: 3rem; \}/)
  assert.match(html, /\.participant-column \{ width: calc\(\(100% - 3rem\) \/ 3\); \}/)
  assert.match(html, /<tr class="turn-row"><th scope="row" rowspan="2">2<\/th>/)
  assert.match(html, /<tr class="status-row">/)
  assert.match(html, /<section class="detail-section"><h2>Extension Decisions<\/h2>/)
  assert.match(html, /white-space: pre-wrap/)
  assert.doesNotMatch(html, /overflow-y|max-height/)
  assert.match(renderTranscript(VALID_TRANSCRIPT.replaceAll("debate-kimi", "debate-custom-agent")), /Custom Agent/)

  const expectedCss = `  :root { color-scheme: dark; }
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
  .summary-section h2, .detail-section h2 { margin-top: 0; }`
  assert.ok(html.includes(`<style>\n${expectedCss}\n</style>`))
})

test("--latest selects newest date-only collision numerically and retains legacy filenames", () => {
  withProject((root, debates) => {
    const paths = [
      join(debates, "2026-08-13-topic.md"),
      join(debates, "2026-08-13-topic-2.md"),
      join(debates, "2026-08-13-topic-10.md"),
      join(debates, "2026-08-13T08-01-32Z-legacy.md"),
    ]
    for (const path of paths) writeFileSync(path, VALID_TRANSCRIPT)
    assert.equal(resolveTranscriptPath(["--latest"], root), paths[3])

    writeFileSync(join(debates, "2026-08-14-topic.md"), VALID_TRANSCRIPT)
    assert.equal(resolveTranscriptPath(["--latest"], root), join(debates, "2026-08-14-topic.md"))
  })
})

test("latest and explicit path reject symlinks and paths outside docs/debates", () => {
  withProject((root, debates) => {
    const outside = join(root, "outside.md")
    writeFileSync(outside, VALID_TRANSCRIPT)
    writeFileSync(join(debates, "2026-08-13-safe.md"), VALID_TRANSCRIPT)
    const link = join(debates, "2026-08-14-link.md")
    symlinkSync(outside, link)
    assert.throws(() => resolveTranscriptPath(["--latest"], root), /symlink/)
    assert.throws(() => resolveTranscriptPath([outside], root), /docs\/debates/)
  })
})

test("standalone CLI generates a sibling HTML file from --latest legacy input", () => {
  withProject((root, debates) => {
    const source = join(debates, "2026-07-26T08-01-32Z-legacy.md")
    const output = source.replace(/\.md$/, ".html")
    writeFileSync(source, VALID_TRANSCRIPT.replace("08:01:32", "08-01-32"))
    const result = spawnSync(process.execPath, [GENERATOR_PATH, "--latest"], {
      cwd: root,
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), output)
    assert.ok(readFileSync(output, "utf8").startsWith("<!DOCTYPE html>\n"))
  })
})

test("standalone CLI accepts one explicit transcript path and rejects missing arguments", () => {
  withProject((root, debates) => {
    const source = join(debates, "2026-07-26-test.md")
    writeFileSync(source, VALID_TRANSCRIPT)
    const success = spawnSync(process.execPath, [GENERATOR_PATH, source], { cwd: root, encoding: "utf8" })
    assert.equal(success.status, 0, success.stderr)
    assert.equal(success.stdout.trim(), source.replace(/\.md$/, ".html"))

    const failure = spawnSync(process.execPath, [GENERATOR_PATH], { cwd: root, encoding: "utf8" })
    assert.equal(failure.status, 2)
    assert.match(failure.stderr, /exactly one transcript path or --latest/)
    assert.doesNotMatch(failure.stderr, /Traceback/)
  })
})
