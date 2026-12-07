import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { Part } from "@opencode-ai/sdk"
import {
  createDebatePlugin,
  errorPrompt,
  parseDebateArguments,
  replaceParts,
  trimSurroundingQuotes,
  validPrompt,
} from "../src/debate.ts"
import { DEBATE_PARTICIPANTS, DebateConfigError, type DebateRegistry } from "../src/participants.ts"
import {
  COORDINATOR_PROMPT,
  PARTICIPANT_PERMISSION,
  PARTICIPANT_PROMPT,
  buildCoordinatorPrompt,
  coordinatorPermission,
  createServer,
  participantTaskPermission,
} from "../index.ts"
import { PERSIST_DEBATE_TRANSCRIPT_TOOL } from "../src/transcript-persistence.ts"
import {
  MINI_DEBATE_ALIAS_PREFIX,
  MINI_DEBATE_COMMAND,
} from "../src/mini-debate/plugin.ts"

function markdownBody(source: string): string {
  const match = /^---\n[\s\S]*?\n---\n\n([\s\S]*)$/.exec(source)
  assert.ok(match, "expected YAML frontmatter")
  return match[1].trimEnd()
}

const DYNAMIC_REGISTRY: DebateRegistry = {
  participants: [
    { agent: "one", description: "One", model: "provider/one" },
    { agent: "two", description: "Two", model: "provider/two" },
    { agent: "three", description: "Three", model: "provider/three" },
    { agent: "four", description: "Four", model: "provider/four" },
    { agent: "five", description: "Five", model: "provider/five" },
    { agent: "six", description: "Six", model: "provider/six" },
  ],
  sets: {
    default: ["one", "two", "three"],
    custom: ["four", "five", "six"],
  },
  continuationBySet: {
    default: "ask",
    custom: "discretion",
  },
  defaultSet: "custom",
}

const HANDOFF_REGISTRY: DebateRegistry = {
  ...DYNAMIC_REGISTRY,
  defaultSet: "default",
  miniDebate: { enabled: true, participant: "one", maxRounds: 3 },
}

const MINI_ALIAS_ONE = `${MINI_DEBATE_ALIAS_PREFIX}one`

type HandoffHooks = Awaited<ReturnType<ReturnType<typeof createServer>>>

function handoffInput() {
  const directory = "/tmp/project"
  const sessions = new Map<string, { id: string; agent: string; directory: string }>([
    ["handoff", { id: "handoff", agent: "build", directory }],
  ])
  return {
    input: {
      client: {
        app: { log: async () => ({ data: true }) },
        session: {
          messages: async () => ({ data: [] }),
          get: async ({ path }: { path: { id: string } }) => {
            const record = sessions.get(path.id)
            return record ? { data: { ...record } } : { data: null }
          },
        },
      },
      directory,
      worktree: directory,
    } as never,
    sessions,
  }
}

async function createHandoffHooks(): Promise<HandoffHooks> {
  const server = createServer(() => HANDOFF_REGISTRY)
  return server(handoffInput().input)
}

async function runCommand(
  hooks: HandoffHooks,
  command: string,
  sessionID: string,
  args: string,
): Promise<string> {
  const output = { parts: [{ type: "text" as const, text: "" }] }
  await hooks["command.execute.before"]!({ command, sessionID, arguments: args }, output as never)
  return output.parts.map((part) => part.text).join("")
}

async function dispatchTask(
  hooks: HandoffHooks,
  sessionID: string,
  callID: string,
  args: Record<string, unknown>,
) {
  await hooks["tool.execute.before"]!({ tool: "task", sessionID, callID }, { args: { ...args } } as never)
}

function probeMiniTask(hooks: HandoffHooks, sessionID: string, callID: string) {
  return dispatchTask(hooks, sessionID, callID, {
    description: "Participant",
    prompt: "invalid",
    subagent_type: MINI_ALIAS_ONE,
  })
}

function probeManualTask(hooks: HandoffHooks, sessionID: string, callID: string) {
  return dispatchTask(hooks, sessionID, callID, {
    description: "Ordinary",
    prompt: "ordinary task",
    subagent_type: "general",
  })
}

function matchesPermissionPattern(value: string, pattern: string): boolean {
  let escaped = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*").replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"
  return new RegExp(`^${escaped}$`, process.platform === "win32" ? "si" : "s").test(value.replaceAll("\\", "/"))
}

function effectiveTaskPermission(permission: unknown, value: string): string {
  let action = "ask"
  if (typeof permission === "string") {
    return matchesPermissionPattern(value, "*") ? permission : action
  }
  if (typeof permission !== "object" || permission === null) return action
  for (const [name, rules] of Object.entries(permission as Record<string, unknown>)) {
    if (!matchesPermissionPattern("task", name)) continue
    if (typeof rules === "string") {
      if (matchesPermissionPattern(value, "*")) action = rules
      continue
    }
    if (typeof rules !== "object" || rules === null) continue
    for (const [pattern, candidate] of Object.entries(rules as Record<string, unknown>)) {
      if (typeof candidate !== "string") continue
      if (matchesPermissionPattern(value, pattern)) action = candidate
    }
  }
  return action
}

function miniInvocationId(text: string): string {
  const match = /BEGIN MINI_DEBATE_INVOCATION [^\n]+\n([^\n]+)\nEND MINI_DEBATE_INVOCATION/u.exec(text)
  assert.ok(match, `mini-debate prompt missing invocation payload: ${text}`)
  return (JSON.parse(match[1]) as { mini_debate_id: string }).mini_debate_id
}

async function dispatchMiniRound(
  hooks: HandoffHooks,
  sessionID: string,
  callID: string,
  miniDebateId: string,
) {
  await dispatchTask(hooks, sessionID, callID, {
    description: "Participant",
    prompt: JSON.stringify({ mini_debate_id: miniDebateId, round: 1, turn: "opening" }),
    subagent_type: MINI_ALIAS_ONE,
  })
}

test("default rounds when --rounds absent", () => {
  const r = parseDebateArguments("compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.rounds, 3)
    assert.equal(r.topic, "compare two options")
  }
})

test("--rounds sets the round count", () => {
  const r = parseDebateArguments("--rounds 5 compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.rounds, 5)
    assert.equal(r.topic, "compare two options")
  }
})

test("--rounds=N equals syntax", () => {
  const r = parseDebateArguments("--rounds=5 compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.rounds, 5)
    assert.equal(r.topic, "compare two options")
  }
})

test("empty topic is valid with default rounds", () => {
  const r = parseDebateArguments("")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.topic, "")
    assert.equal(r.rounds, 3)
  }
})

test("--rounds 0 is rejected", () => {
  const r = parseDebateArguments("--rounds 0 topic")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /positive integer/)
})

test("--rounds above the cap is rejected", () => {
  const r = parseDebateArguments("--rounds 11 topic")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /between 1 and 10/)
})

test("--rounds with a huge digit string is rejected (safe integer guard)", () => {
  const r = parseDebateArguments("--rounds 9999999999999999999999 topic")
  assert.equal(r.ok, false)
})

test("--rounds without a value is rejected", () => {
  const r = parseDebateArguments("--rounds")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /positive integer/)
})

test("duplicate --rounds is rejected", () => {
  const r = parseDebateArguments("--rounds 2 --rounds 5 topic")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /only be specified once/)
})

test("negative --rounds is rejected", () => {
  const r = parseDebateArguments("--rounds -3 topic")
  assert.equal(r.ok, false)
})

test("unknown option is rejected", () => {
  const r = parseDebateArguments("--foo topic")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /Unsupported option/)
})

test("default set when --set absent", () => {
  const r = parseDebateArguments("compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.set, "default")
    assert.equal(r.topic, "compare two options")
  }
})

test("--set:alt sets the participant set", () => {
  const r = parseDebateArguments("--set:alt compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.set, "alt")
    assert.equal(r.topic, "compare two options")
    assert.equal(r.rounds, 3)
  }
})

test("--set:default sets the set explicitly", () => {
  const r = parseDebateArguments("--set:default compare two options")
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.set, "default")
})

test("--set:alt combines with --rounds", () => {
  const r = parseDebateArguments("--rounds 5 --set:alt compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.rounds, 5)
    assert.equal(r.set, "alt")
    assert.equal(r.topic, "compare two options")
  }
})

test("--set order does not matter", () => {
  const r = parseDebateArguments("--set:alt --rounds 5 compare two options")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.rounds, 5)
    assert.equal(r.set, "alt")
  }
})

test("unknown --set value is rejected", () => {
  const r = parseDebateArguments("--set:fast compare two options")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /Unsupported --set value/)
})

test("configured set names are accepted dynamically", () => {
  const result = parseDebateArguments("--set:custom compare two options", DYNAMIC_REGISTRY)

  assert.deepEqual(result, {
    ok: true,
    topic: "compare two options",
    rounds: 3,
    set: "custom",
  })
})

test("set errors list the dynamically configured choices", () => {
  const result = parseDebateArguments("--set:missing compare two options", DYNAMIC_REGISTRY)

  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.error, /--set:default/)
    assert.match(result.error, /--set:custom/)
    assert.doesNotMatch(result.error, /--set:alt/)
  }
})

test("inherited object properties are not accepted as configured sets", () => {
  const result = parseDebateArguments("--set:toString compare two options", DYNAMIC_REGISTRY)

  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /Unsupported --set value/)
})

test("configured default set is used when --set is absent", () => {
  assert.deepEqual(parseDebateArguments("compare two options", DYNAMIC_REGISTRY), {
    ok: true,
    topic: "compare two options",
    rounds: 3,
    set: "custom",
  })
})

test("empty --set value is rejected", () => {
  const r = parseDebateArguments("--set: compare two options")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /--set requires a value/)
})

test("bare --set is rejected as an unsupported option", () => {
  const r = parseDebateArguments("--set compare two options")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /Unsupported option/)
})

test("duplicate --set is rejected", () => {
  const r = parseDebateArguments("--set:alt --set:default compare two options")
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /only be specified once/)
})

test("--set after the first topic token is part of the topic", () => {
  const r = parseDebateArguments("review --set:alt in the topic")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.set, "default")
    assert.equal(r.topic, "review --set:alt in the topic")
  }
})

test("-- separator treats --set:alt as part of the topic", () => {
  const r = parseDebateArguments("-- --set:alt not an option")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.set, "default")
    assert.equal(r.topic, "--set:alt not an option")
  }
})

test("validPrompt emits the alt participant set", () => {
  const p = validPrompt("my topic", 5, "alt", "abc123")
  assert.match(p, /Participant set: alt/)
  assert.match(p, /Participant 1: debate-glm/)
  assert.match(p, /Participant 2: debate-qwen/)
  assert.match(p, /Participant 3: debate-openai/)
})

test("validPrompt emits the default participant set by default", () => {
  const p = validPrompt("my topic", 5, "default", "abc123")
  assert.match(p, /Participant set: default/)
  assert.match(p, /Participant 1: debate-kimi/)
  assert.match(p, /Participant 2: debate-anthropic/)
  assert.match(p, /Participant 3: debate-openai/)
})

test("validPrompt resolves participants from supplied sets", () => {
  const prompt = validPrompt("my topic", 2, "custom", "abc123", DYNAMIC_REGISTRY.sets)

  assert.match(prompt, /Participant set: custom/)
  assert.match(prompt, /Participant 1: four/)
  assert.match(prompt, /Participant 2: five/)
  assert.match(prompt, /Participant 3: six/)
})

test("validPrompt defaults an omitted continuation mode to ask", () => {
  const prompt = validPrompt("my topic", 2, "custom", "abc123", DYNAMIC_REGISTRY.sets)

  assert.match(prompt, /^Continuation mode: ask$/m)
})

test("validPrompt emits an explicit discretion continuation mode", () => {
  const prompt = validPrompt(
    "my topic",
    2,
    "custom",
    "abc123",
    DYNAMIC_REGISTRY.sets,
    "discretion",
  )

  assert.match(prompt, /^Continuation mode: discretion$/m)
})

test("createDebatePlugin propagates each selected set's continuation mode", async () => {
  const hooks = await createDebatePlugin(DYNAMIC_REGISTRY)({} as never)
  const before = hooks["command.execute.before"]
  assert.ok(before)

  for (const [set, continuation] of [["default", "ask"], ["custom", "discretion"]] as const) {
    const output: { parts: Part[] } = { parts: [] }
    await before({ command: "debate", arguments: `--set:${set} my topic` } as never, output)

    assert.equal(output.parts[0]?.type, "text")
    assert.match(output.parts[0]?.text ?? "", new RegExp(`^Continuation mode: ${continuation}$`, "m"))
  }
})

test("createDebatePlugin uses one registry for parsing and prompt resolution", async () => {
  const plugin = createDebatePlugin(DYNAMIC_REGISTRY)
  const hooks = await plugin({} as never)
  const before = hooks["command.execute.before"]
  assert.ok(before)
  const output: { parts: Part[] } = { parts: [] }

  await before({ command: "debate", arguments: "--set:custom my topic" } as never, output)

  assert.equal(output.parts[0]?.type, "text")
  assert.match(output.parts[0]?.text ?? "", /Participant 1: four/)
})

test("configured default set reaches prompt participant resolution", async () => {
  const hooks = await createDebatePlugin(DYNAMIC_REGISTRY)({} as never)
  const before = hooks["command.execute.before"]
  assert.ok(before)
  const output: { parts: Part[] } = { parts: [] }

  await before({ command: "debate", arguments: "my topic" } as never, output)

  const firstPart = output.parts[0]
  assert.equal(firstPart?.type, "text")
  if (firstPart?.type === "text") {
    assert.match(firstPart.text, /Participant set: custom/)
    assert.match(firstPart.text, /Participant 1: four/)
  }
})

test("debate agent consumes resolved participants without owning set order", () => {
  const prompt = readFileSync(new URL("../.opencode/agents/debate.md", import.meta.url), "utf8")
  assert.match(prompt, /Resolved participants/)
  assert.match(prompt, /Participant 1`, `Participant 2`, and `Participant 3` from the parsed request/)
  assert.doesNotMatch(prompt, /`default` set: `Participant 1` uses the `debate-/)
  assert.doesNotMatch(prompt, /`alt` set: `Participant 1` uses the `debate-/)
  assert.doesNotMatch(prompt, /`default` → `debate-/)
  assert.doesNotMatch(prompt, /`alt` → `debate-/)
})

test("static and plugin participant prompts are identical", () => {
  const body = readFileSync(new URL("../scripts/debate-participant-body.md", import.meta.url), "utf8")
  assert.equal(PARTICIPANT_PROMPT, body.trimEnd())
})

test("static and project-local coordinator prompts are identical", () => {
  const source = readFileSync(new URL("../.opencode/agents/debate.md", import.meta.url), "utf8")
  assert.equal(COORDINATOR_PROMPT, markdownBody(source))
})

test("coordinator batches round one and staggers later-round sends while answers overlap", () => {
  assert.match(COORDINATOR_PROMPT, /Round 1 uses a concurrent three-task batch/)
  assert.match(COORDINATOR_PROMPT, /later rounds dispatch one fully prepared task prompt immediately before preparing the next/)
  assert.match(COORDINATOR_PROMPT, /keep participant answers overlapping/)
  const round1Section = /^Round 1 flow:\n([\s\S]*?)^Round 1 participant prompt template:/m.exec(COORDINATOR_PROMPT)?.[1]
  assert.ok(round1Section)
  assert.match(
    round1Section,
    /all three participant `task` calls in a single coordinator response[\s\S]*Do not wait for one participant's task result before issuing the other two calls[\s\S]*wait for all three task results before formatting, storing, or forwarding the round/,
  )

  const round2Section = /^Round 2\+ flow:\n([\s\S]*?)^Round 2\+ participant prompt template:/m.exec(COORDINATOR_PROMPT)?.[1]
  assert.ok(round2Section)
  assert.match(round2Section, /participant-number order[\s\S]*prepare that participant's full normal prompt[\s\S]*issue that participant's resumed `task` call immediately/)
  assert.match(round2Section, /Wait only until the current task's request has actually been sent, or until a pre-send failure is reported/)
  assert.match(round2Section, /After all three task calls have been sent, wait for all three task results before formatting, storing, or forwarding the round/)
  assert.doesNotMatch(round2Section, /single coordinator response as one concurrent batch/)
})

test("coordinator canonicalises the complete round before advancing", () => {
  assert.match(
    COORDINATOR_PROMPT,
    /next round cannot begin until all three responses.*successfully formatted/s,
  )
  assert.match(COORDINATOR_PROMPT, /configured limit or an explicit continuation decision authorises another round/)
  assert.match(COORDINATOR_PROMPT, /Use only the canonical JSON returned by the formatter/)
  assert.match(COORDINATOR_PROMPT, /semantic\/schema errors.*resumed participant.*existing `task_id`/s)
})

test("coordinator task prompts carry structured dispatch markers for every purpose", () => {
  assert.match(
    COORDINATOR_PROMPT,
    /\[DEBATE_DISPATCH purpose=normal participant=<N> round=1 subagent_type=<resolved subagent_type>\]/,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /\[DEBATE_DISPATCH purpose=normal participant=<N> round=<round> subagent_type=<resolved subagent_type>\]/,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /purpose=retry participant=<N> round=<round> subagent_type=<existing subagent_type>/,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /purpose=formatter-correction participant=<N> round=<round> subagent_type=<existing subagent_type>/,
  )
  assert.match(COORDINATOR_PROMPT, /marker.*exactly.*first line/i)
})

test("coordinator states task_id continuity and round-one omission explicitly", () => {
  assert.match(COORDINATOR_PROMPT, /round 1.*omit.*task_id/i)
  assert.match(COORDINATOR_PROMPT, /later rounds.*exact.*saved.*task_id/i)
  assert.match(COORDINATOR_PROMPT, /retry.*exact.*saved.*task_id/i)
  assert.match(COORDINATOR_PROMPT, /formatter correction.*exact.*saved.*task_id/i)
})

test("coordinator does not duplicate the formatter correction completion instruction", () => {
  assert.equal(
    COORDINATOR_PROMPT.toLowerCase().split("repeat until formatting is successful.").length - 1,
    1,
  )
})

test("coordinator formats every participant response before storing or forwarding it", () => {
  assert.match(COORDINATOR_PROMPT, /after every participant response/i)
  assert.match(COORDINATOR_PROMPT, /`format_debate_response`/)
  assert.match(COORDINATOR_PROMPT, /schema `round1` for round 1 and `round2` for later rounds/)
  assert.match(COORDINATOR_PROMPT, /before storing or forwarding/)
  assert.match(COORDINATOR_PROMPT, /Use only the canonical JSON returned by the formatter/)
})

test("coordinator uses syntax-only repairs and exact diagnostics until formatting succeeds", () => {
  assert.match(COORDINATOR_PROMPT, /syntax-preserving repair/i)
  assert.match(COORDINATOR_PROMPT, /semantic\/schema errors.*exact diagnostic.*resumed participant/i)
  assert.match(COORDINATOR_PROMPT, /exact diagnostic/i)
  assert.match(COORDINATOR_PROMPT, /repeat until .*successful/i)
  assert.match(COORDINATOR_PROMPT, /record .*failed .* under `## JSON Parsing Problems`/i)
  assert.match(COORDINATOR_PROMPT, /Never infer .*status/i)
  assert.doesNotMatch(COORDINATOR_PROMPT, /strip any markdown code fence, then extract the substring/)
  assert.doesNotMatch(COORDINATOR_PROMPT, /treat both statuses for that participant as `false`/)
})

test("coordinator keeps syntax and semantic formatting corrections separate", () => {
  assert.doesNotMatch(COORDINATOR_PROMPT, /syntax or semantic formatting retry may resume/i)
  assert.match(
    COORDINATOR_PROMPT,
    /Syntax errors remain coordinator-side syntax-preserving repairs; do not resume a participant merely for a syntax error\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /A semantic\/schema formatting retry may resume only the affected participant with its existing `task_id` and `subagent_type`/,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /Neither a syntax-preserving repair nor a semantic\/schema formatting retry advances the debate or starts a normal next round\./,
  )
})

test("syntax repairs are resubmitted and repeated until canonical formatter output", () => {
  const syntaxRepairClause = /^- If the formatter reports a syntax error,[^\n]+$/m.exec(COORDINATOR_PROMPT)?.[0]
  assert.ok(syntaxRepairClause)
  assert.match(syntaxRepairClause, /resubmit the repaired response to `format_debate_response`/)
  assert.match(syntaxRepairClause, /repeat syntax-preserving repair attempts until the formatter returns canonical output/)
})

test("coordinator preserves task failure retry and abort handling separately from formatting", () => {
  assert.match(COORDINATOR_PROMPT, /If a participant task fails, times out, or returns empty output, retry that participant once/)
  assert.match(COORDINATOR_PROMPT, /If it fails again, stop the debate and produce a final synthesis/)
  assert.match(COORDINATOR_PROMPT, /Formatting failures are not participant task failures/)
})

test("coordinator applies ask and discretion continuation modes without a hard cap", () => {
  assert.match(COORDINATOR_PROMPT, /`ask` mode.*Question tool/s)
  assert.match(COORDINATOR_PROMPT, /`discretion` mode/s)
  assert.match(COORDINATOR_PROMPT, /Question, one autonomous extra round, or synthesis/s)
  assert.match(COORDINATOR_PROMPT, /three false `consensus_reached` values.*guidance, not a hard trigger/s)
  assert.match(COORDINATOR_PROMPT, /re-evaluate after each extension/is)
  assert.match(COORDINATOR_PROMPT, /no hard extension cap/s)
})

test("every continuation Question has one neutral procedural rationale", () => {
  assert.match(
    COORDINATOR_PROMPT,
    /Whenever a continuation decision uses the `Question` tool, include exactly one concise procedural rationale based only on debate process state or quality\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /Do not add substantive coordinator debate arguments, new research, or topic conclusions to any continuation `Question`\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /This same rationale, recommendation, and option-marking policy applies to the ask-mode continuing recommendation Question, every discretion-mode Question, and the discretion-mode Question used when all participants recommend stopping but ordinary early stop did not trigger\./,
  )
})

test("coordinator makes an advisory recommendation for every continuation Question", () => {
  assert.match(
    COORDINATOR_PROMPT,
    /Before every continuation `Question`, make your own neutral coordinator recommendation: stop, one more round, three more rounds, or a custom positive count\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /Base it only on debate process state or quality; do not merely repeat a participant recommendation\./,
  )
  assert.match(COORDINATOR_PROMPT, /The recommendation is advisory; the user still chooses\./)
})

test("continuation Questions mark only the matching fixed or custom recommendation", () => {
  assert.match(
    COORDINATOR_PROMPT,
    /If and only if the recommendation is one of the three fixed choices \(`1 more round`, `3 more rounds`, or `Stop and synthesise now`\), append `\(Recommended\)` to exactly that one matching fixed option and to no other fixed option\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /If the recommendation is a custom positive count, append `\(Recommended\)` to none of the fixed options, state the exact positive count as the advisory recommendation, and do not add or invent a fourth fixed option\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /The user still chooses among the fixed options or enters a custom numeric value under the existing handling\./,
  )
  assert.match(
    COORDINATOR_PROMPT,
    /This same rationale, recommendation, and option-marking policy applies to the ask-mode continuing recommendation Question, every discretion-mode Question, and the discretion-mode Question used when all participants recommend stopping but ordinary early stop did not trigger\./,
  )
})

test("coordinator continuation status matrix scopes all-recommend-stopping to ask mode", () => {
  const statusMatrix = [
    {
      state: "consensus is not unanimous and all recommend stopping in discretion mode",
      expected: /In `discretion` mode[^\n]+always make the three-way choice[^\n]+including when all participants recommend stopping but ordinary early stop did not trigger/,
    },
    {
      state: "discretion asks neutrally when all recommend stopping without consensus",
      expected: /^- If choosing Question in discretion mode, including when all participants recommend stopping but ordinary early stop did not trigger, include exactly one concise procedural rationale and your own neutral advisory recommendation under the policy above\. When all participants recommend stopping without unanimous consensus, ask: "The debate reached the configured round limit without unanimous consensus\. How many additional rounds should we run\?" Otherwise, use the current Question flow\. In either case, use the same fixed options, recommendation marking, and custom numeric\/non-numeric response handling as the ask-mode Question flow; do not add substantive arguments for or against the topic, new research, or topic conclusions\.$/m,
    },
    {
      state: "consensus is not unanimous and all recommend stopping in ask mode",
      expected: /In `ask` mode[^\n]+if all participants recommend stopping, proceed to final synthesis/,
    },
    {
      state: "all consensus and stopping statuses are true in either mode",
      expected: /stop early only if all participants' latest `consensus_reached` and `recommend_stopping` values are both `true`/,
    },
    {
      state: "at least one participant recommends continuing in ask mode",
      expected: /In `ask` mode[^\n]+at least one participant's latest `recommend_stopping` is `false`, use the Question tool/,
    },
    {
      state: "ask mode retains its continuing-recommendation Question wording",
      expected: /^- Ask: "The debate reached the configured round limit\. At least one participant recommends continuing\. How many additional rounds should we run\?"$/m,
    },
  ]

  for (const { state, expected } of statusMatrix) {
    assert.match(COORDINATOR_PROMPT, expected, state)
  }
  assert.doesNotMatch(
    COORDINATOR_PROMPT,
    /after all participants recommend stopping at `effective_max_rounds`/,
  )
  const neutralQuestionClause = /^- If choosing Question in discretion mode, including when all participants recommend stopping[^\n]+$/m.exec(COORDINATOR_PROMPT)?.[0]
  assert.ok(neutralQuestionClause)
  assert.doesNotMatch(neutralQuestionClause, /recommends continuing/)
})

test("coordinator retains the request topic token in the multiline transcript topic block", () => {
  assert.match(COORDINATOR_PROMPT, /retain the request topic token/is)
  assert.match(COORDINATOR_PROMPT, /\*\*Topic:\*\* <!-- BEGIN TOPIC <token> -->/)
  assert.match(COORDINATOR_PROMPT, /<topic copied verbatim>/)
  assert.match(COORDINATOR_PROMPT, /<!-- END TOPIC <token> -->/)
})

test("coordinator delegates date and transcript persistence to the custom tool", () => {
  assert.match(COORDINATOR_PROMPT, /persist_debate_transcript/)
  assert.match(COORDINATOR_PROMPT, /<timestamp>.*placeholder/i)
  assert.match(COORDINATOR_PROMPT, /slug/i)
  assert.doesNotMatch(COORDINATOR_PROMPT, /date -u \+%Y-%m-%dT%H-%M-%SZ/)
  assert.doesNotMatch(COORDINATOR_PROMPT, /generate_html\.py --latest/)
  assert.doesNotMatch(COORDINATOR_PROMPT, /Use the `write` or `edit` tool/)
})

test("task permissions are derived from the participant registry", () => {
  assert.deepEqual(participantTaskPermission(), {
    "*": "deny",
    ...Object.fromEntries(DEBATE_PARTICIPANTS.map(({ agent }) => [agent, "allow"])),
  })
})

test("runtime registration uses every effective participant and omits absent variants", async () => {
  let loads = 0
  const server = createServer(() => {
    loads++
    return DYNAMIC_REGISTRY
  })
  const hooks = await server({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)
  const configHook = hooks.config
  assert.ok(configHook)
  const config: any = {
    permission: {
      bash: "allow",
      task: {
        one: "allow",
        "*": "allow",
        general: "ask",
      },
    },
    agent: {
      build: {
        mode: "primary",
        permission: {
          edit: "allow",
          task: {
            one: "allow",
            "*": "allow",
          },
        },
      },
      reviewer: { permission: "allow" },
    },
  }

  await configHook(config)

  assert.equal(loads, 1)
  assert.deepEqual(Object.keys(config.agent).sort(), [
    "build",
    "debate",
    "five",
    "four",
    "one",
    "opencode-debate-auto-five",
    "opencode-debate-auto-four",
    "opencode-debate-auto-six",
    "opencode-debate-mini-five",
    "opencode-debate-mini-four",
    "opencode-debate-mini-one",
    "opencode-debate-mini-six",
    "opencode-debate-mini-three",
    "opencode-debate-mini-two",
    "plan",
    "reviewer",
    "six",
    "three",
    "two",
  ])
  assert.equal(config.agent.one.model, "provider/one")
  assert.equal(Object.hasOwn(config.agent.one, "variant"), false)
  assert.deepEqual(config.permission, {
    bash: "allow",
    start_manual_debate: { '*':'deny', one:'allow',two:'allow',three:'allow',four:'allow',five:'allow',six:'allow' },
    format_debate_response: "deny",
    [PERSIST_DEBATE_TRANSCRIPT_TOOL]: "deny",
    task: {
      "*": "allow",
      general: "ask",
      one: "deny",
      two: "deny",
      three: "deny",
      four: "deny",
      five: "deny",
      six: "deny",
      "opencode-debate-auto-four": "deny",
      "opencode-debate-auto-five": "deny",
      "opencode-debate-auto-six": "deny",
    },
    auto_debate: "deny",
  })
  assert.deepEqual(config.agent.build.permission, {
    edit: "allow",
    start_manual_debate: { '*':'deny', one:'allow',two:'allow',three:'allow',four:'allow',five:'allow',six:'allow' },
    format_debate_response: "deny",
    [PERSIST_DEBATE_TRANSCRIPT_TOOL]: "deny",
    task: {
      "*": "allow",
      one: "deny",
      two: "deny",
      three: "deny",
      four: "deny",
      five: "deny",
      six: "deny",
      "opencode-debate-auto-four": "deny",
      "opencode-debate-auto-five": "deny",
      "opencode-debate-auto-six": "deny",
    },
    auto_debate: "allow",
  })
  assert.equal(config.agent.plan.mode, "primary")
  assert.equal(config.agent.plan.permission.auto_debate, "allow")
  assert.deepEqual(config.agent.reviewer.permission, {
    "*": "allow",
    start_manual_debate: { '*':'deny', one:'allow',two:'allow',three:'allow',four:'allow',five:'allow',six:'allow' },
    format_debate_response: "deny",
    [PERSIST_DEBATE_TRANSCRIPT_TOOL]: "deny",
    task: {
      one: "deny",
      two: "deny",
      three: "deny",
      four: "deny",
      five: "deny",
      six: "deny",
      "opencode-debate-auto-four": "deny",
      "opencode-debate-auto-five": "deny",
      "opencode-debate-auto-six": "deny",
    },
    auto_debate: "allow",
  })
  for (const name of ["one", "two", "three", "four", "five", "six"]) {
    assert.equal(config.agent[name].hidden, true)
    assert.equal(config.agent[name].permission.bash, "ask")
    assert.equal(config.agent[name].permission.task, "deny")
  }
  assert.deepEqual(config.agent.debate.permission.task, {
    "*": "deny",
    one: "allow",
    two: "allow",
    three: "allow",
    four: "allow",
    five: "allow",
    six: "allow",
    "opencode-debate-auto-four": "deny",
    "opencode-debate-auto-five": "deny",
    "opencode-debate-auto-six": "deny",
  })
})

test("configuration failures are logged once and abort plugin initialisation", async () => {
  const error = new DebateConfigError("/tmp/bad.yaml", "participants.bad.model", "expected a non-empty string")
  const logs: unknown[] = []
  const server = createServer(() => {
    throw error
  })

  await assert.rejects(
    server({
      client: {
        app: {
          log: async (entry: unknown) => {
            logs.push(entry)
            return { data: true }
          },
        },
      },
      directory: "/tmp/project",
      worktree: "/tmp/project",
    } as never),
    (thrown: unknown) => thrown === error,
  )
  assert.deepEqual(logs, [{
    body: {
      service: "opencode-debate",
      level: "error",
      message: error.message,
    },
  }])
})

test("a logging failure does not mask the configuration failure", async () => {
  const error = new DebateConfigError("/tmp/bad.yaml", "$", "bad YAML")
  const server = createServer(() => {
    throw error
  })

  await assert.rejects(
    server({
      client: { app: { log: async () => { throw new Error("logging unavailable") } } },
      directory: "/tmp/project",
      worktree: "/tmp/project",
    } as never),
    (thrown: unknown) => thrown === error,
  )
})

test("participant permissions require shell approval and deny external access", () => {
  assert.equal(PARTICIPANT_PERMISSION["*"], "deny")
  assert.equal(PARTICIPANT_PERMISSION.bash, "ask")
  assert.equal(PARTICIPANT_PERMISSION.external_directory, "deny")
  assert.deepEqual(PARTICIPANT_PERMISSION.read, {
    "*": "allow",
    "*.env": "deny",
    "*.env.*": "deny",
    "*.env.example": "allow",
  })
})

test("coordinator permits only the transcript persistence tool for persistence", () => {
  const permission = coordinatorPermission()
  assert.equal(permission[PERSIST_DEBATE_TRANSCRIPT_TOOL], "allow")
  assert.equal(Object.hasOwn(permission, "bash"), false)
  assert.equal(Object.hasOwn(permission, "edit"), false)
  assert.equal(permission["*"], "deny")
  assert.equal(permission.external_directory, "deny")
})

test("server registers the coordinator-only transcript persistence tool", async () => {
  const hooks = await createServer(() => DYNAMIC_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)

  assert.ok(hooks.tool?.[PERSIST_DEBATE_TRANSCRIPT_TOOL])
  assert.ok(hooks.tool?.auto_debate)
})

test("automatic-debate integration composes tools and lifecycle hooks while retaining manual debate parsing", async () => {
  const hooks = await createServer(() => DYNAMIC_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)

  assert.ok(hooks.tool?.auto_debate)
  assert.ok(hooks.tool?.format_debate_response)
  assert.ok(hooks.tool?.[PERSIST_DEBATE_TRANSCRIPT_TOOL])
  assert.ok(hooks["command.execute.before"])
  assert.ok(hooks.event)
  assert.ok(hooks.dispose)
  assert.ok(hooks.config)
  assert.ok(hooks["experimental.chat.system.transform"])
  assert.ok(hooks["experimental.session.compacting"])

  const output: { parts: Part[] } = { parts: [] }
  await hooks["command.execute.before"]!({ command: "debate", sessionID: "coordinator-session", arguments: "topic" }, output)
  assert.match(output.parts[0]?.type === "text" ? output.parts[0].text : "", /^Manual debate command /)
})

test("server composes task dispatch lifecycle hooks", async () => {
  const hooks = await createServer(() => DYNAMIC_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)

  assert.ok(hooks["tool.execute.before"])
  assert.ok(hooks["tool.execute.after"])
  assert.ok(hooks.event)
  assert.ok(hooks.dispose)
})

test("config mirrors user task restrictions to mini aliases without copying plugin denials", async () => {
  const hooks = await createHandoffHooks()
  const config: any = {
    permission: { bash: "allow", task: { "*": "allow", general: "ask", one: "deny" } },
    agent: {
      build: { mode: "primary", permission: { edit: "allow", task: { "*": "allow", two: "deny" } } },
      reviewer: { permission: "allow" },
    },
  }

  await hooks.config!(config)

  const aliasTwo = `${MINI_DEBATE_ALIAS_PREFIX}two`
  const globalTask = config.permission.task
  assert.equal(globalTask[MINI_ALIAS_ONE], "deny")
  assert.equal(Object.hasOwn(globalTask, aliasTwo), false)
  assert.equal(globalTask["*"], "allow")
  assert.equal(globalTask.general, "ask")
  assert.equal(globalTask.one, "deny")
  assert.equal(effectiveTaskPermission(config.permission, MINI_ALIAS_ONE), "deny")
  assert.equal(effectiveTaskPermission(config.permission, aliasTwo), "allow")
  const globalKeys = Object.keys(globalTask)
  assert.ok(
    globalKeys.indexOf(MINI_ALIAS_ONE) < globalKeys.indexOf("one"),
    "the alias mirror must precede the plugin participant denials",
  )
  for (const { agent } of HANDOFF_REGISTRY.participants) assert.equal(globalTask[agent], "deny")

  const agentTask = config.agent.build.permission.task
  assert.equal(agentTask[aliasTwo], "deny")
  assert.equal(Object.hasOwn(agentTask, MINI_ALIAS_ONE), false)
  assert.equal(effectiveTaskPermission(config.agent.build.permission, "one"), "deny")
  assert.equal(effectiveTaskPermission(config.agent.build.permission, aliasTwo), "deny")
  assert.equal(effectiveTaskPermission(config.agent.build.permission, "general"), "allow")

  const reviewerTask = config.agent.reviewer.permission.task
  assert.equal(Object.hasOwn(reviewerTask, MINI_ALIAS_ONE), false)
  assert.equal(effectiveTaskPermission(config.agent.reviewer.permission, MINI_ALIAS_ONE), "allow")
  assert.equal(effectiveTaskPermission(config.agent.reviewer.permission, "one"), "deny")
})

test("config preserves explicit alias rules and never adds alias allows", async () => {
  const hooks = await createHandoffHooks()
  const config: any = {
    permission: { task: { one: "deny", [MINI_ALIAS_ONE]: "allow" } },
  }

  await hooks.config!(config)

  assert.equal(config.permission.task[MINI_ALIAS_ONE], "allow")
  assert.equal(effectiveTaskPermission(config.permission, MINI_ALIAS_ONE), "allow")
})

test("config leaves alias-only wildcard restrictions intact at global and agent layers", async () => {
  const aliasWildcard = `${MINI_DEBATE_ALIAS_PREFIX}*`
  const aliases = HANDOFF_REGISTRY.participants.map(({ agent }) => `${MINI_DEBATE_ALIAS_PREFIX}${agent}`)
  const cases = [
    { action: "deny", map: { [aliasWildcard]: "deny" } },
    { action: "ask", map: { [aliasWildcard]: "ask" } },
  ] as const

  for (const layer of ["global", "agent"] as const) {
    for (const item of cases) {
      const hooks = await createHandoffHooks()
      const config: any = layer === "global"
        ? { permission: { task: { ...item.map } } }
        : { agent: { build: { mode: "primary", permission: { task: { ...item.map } } } } }
      await hooks.config!(config)
      const permission = layer === "global" ? config.permission : config.agent.build.permission
      for (const alias of aliases) {
        assert.equal(Object.hasOwn(permission.task, alias), false, `${layer} ${alias} must not gain an exact mirror`)
        assert.equal(effectiveTaskPermission(permission, alias), item.action, `${layer} ${alias}`)
      }
    }
  }
})

test("config mirrors explicit original restrictions without relaxing stricter alias rules", async () => {
  const aliasWildcard = `${MINI_DEBATE_ALIAS_PREFIX}*`

  const stricter = await createHandoffHooks()
  const stricterConfig: any = { permission: { task: { "on*": "ask", [aliasWildcard]: "deny" } } }
  await stricter.config!(stricterConfig)
  assert.equal(Object.hasOwn(stricterConfig.permission.task, MINI_ALIAS_ONE), false)
  assert.equal(effectiveTaskPermission(stricterConfig.permission, MINI_ALIAS_ONE), "deny")

  const looser = await createHandoffHooks()
  const looserConfig: any = { permission: { task: { "on*": "deny", [aliasWildcard]: "allow" } } }
  await looser.config!(looserConfig)
  assert.equal(looserConfig.permission.task[MINI_ALIAS_ONE], "deny")
  assert.equal(effectiveTaskPermission(looserConfig.permission, MINI_ALIAS_ONE), "deny")
})

test("starting /mini-debate hands off from an active manual session", async () => {
  const hooks = await createHandoffHooks()

  await runCommand(hooks, "debate", "handoff", "topic")
  await probeManualTask(hooks, "handoff", "before")

  const text = await runCommand(hooks, MINI_DEBATE_COMMAND, "handoff", "A topic")
  assert.match(text, /BEGIN MINI_DEBATE_INVOCATION/)

  await probeManualTask(hooks, "handoff", "after")
  await assert.rejects(probeMiniTask(hooks, "handoff", "alias"), /not canonical JSON/)
})

test("starting /debate hands off from an idle mini invocation", async () => {
  const hooks = await createHandoffHooks()

  const text = await runCommand(hooks, MINI_DEBATE_COMMAND, "handoff", "A topic")
  assert.match(text, /BEGIN MINI_DEBATE_INVOCATION/)
  await assert.rejects(probeMiniTask(hooks, "handoff", "before"), /not canonical JSON/)

  await runCommand(hooks, "debate", "handoff", "topic")
  await assert.rejects(probeMiniTask(hooks, "handoff", "after"), /no active mini-debate invocation/i)
  await probeManualTask(hooks, "handoff", "manual")
})

test("an active mini task rejects the manual start without erasing mini state", async () => {
  const hooks = await createHandoffHooks()
  const text = await runCommand(hooks, MINI_DEBATE_COMMAND, "handoff", "A topic")
  await dispatchMiniRound(hooks, "handoff", "mini-call", miniInvocationId(text))

  await assert.rejects(runCommand(hooks, "debate", "handoff", "topic"), /in flight/i)

  await assert.rejects(
    dispatchMiniRound(hooks, "handoff", "mini-retry", miniInvocationId(text)),
    /already in flight/i,
  )
  await probeManualTask(hooks, "handoff", "ordinary")
})

test("an ordinary foreground task does not create a manual debate dispatch lock", async () => {
  const hooks = await createHandoffHooks()
  await runCommand(hooks, "debate", "handoff", "topic")
  await dispatchTask(hooks, "handoff", "manual-call", {
    description: "Participant 1",
    prompt: "[DEBATE_DISPATCH purpose=normal participant=1 round=1 subagent_type=one]\nReturn the participant response.",
    subagent_type: "one",
  })

  const text = await runCommand(hooks, MINI_DEBATE_COMMAND, "handoff", "A topic")
  assert.match(text, /BEGIN MINI_DEBATE_INVOCATION/)
  await probeManualTask(hooks, "handoff", "ordinary")
  await assert.rejects(probeMiniTask(hooks, "handoff", "alias"), /not canonical JSON/)
})

test("invalid command parses cannot release the other side's state", async () => {
  const mini = await createHandoffHooks()
  const miniText = await runCommand(mini, MINI_DEBATE_COMMAND, "handoff", "A topic")
  assert.match(miniText, /BEGIN MINI_DEBATE_INVOCATION/)
  const invalidDebate = await runCommand(mini, "debate", "handoff", "--bogus")
  assert.match(invalidDebate, /arguments are invalid/i)
  await assert.rejects(probeMiniTask(mini, "handoff", "alias"), /not canonical JSON/)

  const manual = await createHandoffHooks()
  await runCommand(manual, "debate", "handoff", "topic")
  const invalidMini = await runCommand(manual, MINI_DEBATE_COMMAND, "handoff", "--rounds 0 topic")
  assert.match(invalidMini, /Mini-debate command unavailable/)
  await probeManualTask(manual, "handoff", "ordinary")
})

test("server composes debate command handling before dispatch validation", async () => {
  const hooks = await createServer(() => DYNAMIC_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) }, session: { messages: async () => ({data:[]}) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)
  assert.ok(hooks["command.execute.before"])
  assert.ok(hooks["tool.execute.before"])

  const output: { parts: Part[] } = { parts: [] }
  await hooks["command.execute.before"](
    { command: "debate", sessionID: "coordinator-session", arguments: "topic" },
    output,
  )
  assert.match(output.parts[0]?.type === "text" ? output.parts[0].text : "", /^Manual debate command /)
  await hooks["tool.execute.before"](
      { tool: "task", sessionID: "coordinator-session", callID: "ordinary-call" },
      { args: { description: "ordinary", prompt: "ordinary", subagent_type: "general" } },
  )
})

test("static coordinator task permissions contain every registry agent", () => {
  const source = readFileSync(new URL("../.opencode/agents/debate.md", import.meta.url), "utf8")
  for (const { agent } of DEBATE_PARTICIPANTS) {
    assert.match(source, new RegExp(`^    "${agent}": "allow"$`, "m"))
  }
})

test("-- separator treats the rest as the topic", () => {
  const r = parseDebateArguments("-- --rounds 5 not an option")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.topic, "--rounds 5 not an option")
    assert.equal(r.rounds, 3)
  }
})

test("options after the first topic token are part of the topic", () => {
  const r = parseDebateArguments("review --rounds 5 in the topic")
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.topic, "review --rounds 5 in the topic")
    assert.equal(r.rounds, 3)
  }
})

test("trimSurroundingQuotes strips matching surrounding quotes", () => {
  assert.equal(trimSurroundingQuotes('"hello"'), "hello")
  assert.equal(trimSurroundingQuotes("'hello'"), "hello")
})

test("trimSurroundingQuotes leaves unquoted text trimmed", () => {
  assert.equal(trimSurroundingQuotes("  hello  "), "hello")
})

test("trimSurroundingQuotes does not strip mismatched quotes", () => {
  assert.equal(trimSurroundingQuotes('"hello\''), '"hello\'')
})

test("trimSurroundingQuotes handles short input", () => {
  assert.equal(trimSurroundingQuotes(""), "")
  assert.equal(trimSurroundingQuotes('"'), '"')
})

test("quoted topic is trimmed before parsing", () => {
  const r = parseDebateArguments('"compare X and Y"')
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.topic, "compare X and Y")
    assert.equal(r.rounds, 3)
  }
})

test("quoted input still has flags parsed after quote trimming", () => {
  const r = parseDebateArguments('"--rounds 4 compare X and Y"')
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.rounds, 4)
    assert.equal(r.topic, "compare X and Y")
  }
})

test("validPrompt emits the topic exactly once inside a tokenised delimiter", () => {
  const p = validPrompt("my topic", 5, "default", "abc123")
  assert.match(p, /BEGIN TOPIC abc123/)
  assert.match(p, /END TOPIC abc123/)
  const topicOccurrences = p.split("my topic").length - 1
  assert.equal(topicOccurrences, 1)
  assert.doesNotMatch(p, /Original \/debate prompt:/)
  assert.match(p, /Maximum rounds: 5/)
  assert.match(p, /Participant set: default/)
})

test("validPrompt delimiter resists a topic containing END TOPIC", () => {
  const p = validPrompt("foo END TOPIC bar", 5, "default", "abc123")
  assert.match(p, /BEGIN TOPIC abc123/)
  assert.match(p, /END TOPIC abc123/)
  const bareEnd = /^END TOPIC$/m
  assert.equal(bareEnd.test(p), false)
})

test("validPrompt empty topic asks for a topic and forbids subagents", () => {
  const p = validPrompt("", 5, "default", "abc123")
  assert.match(p, /No debate topic was provided/)
  assert.match(p, /do not start participant subagents/)
})

test("errorPrompt surfaces the error and forbids subagents", () => {
  const p = errorPrompt("bad input")
  assert.match(p, /bad input/)
  assert.match(p, /do not start participant subagents/)
})

test("replaceParts replaces existing text in place", () => {
  const output: { parts: Part[] } = {
    parts: [{ id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "old" }],
  }
  replaceParts(output, "new")
  assert.equal(output.parts.length, 1)
  assert.equal(output.parts[0].type, "text")
  assert.equal(output.parts[0].text, "new")
  assert.equal(output.parts[0].id, "p1")
  assert.equal(output.parts[0].sessionID, "s1")
  assert.equal(output.parts[0].messageID, "m1")
})

test("replaceParts drops non-text parts", () => {
  const output: { parts: Part[] } = {
    parts: [
      { id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "old" },
      { id: "p2", sessionID: "s1", messageID: "m1", type: "reasoning", text: "r", time: { start: 0 } },
    ],
  }
  replaceParts(output, "new")
  assert.equal(output.parts.length, 1)
  assert.equal(output.parts[0].type, "text")
  assert.equal(output.parts[0].text, "new")
})

test("replaceParts pushes a synthetic text part when no existing text", () => {
  const output: { parts: Part[] } = { parts: [] }
  replaceParts(output, "fresh")
  assert.equal(output.parts.length, 1)
  assert.equal(output.parts[0].type, "text")
  assert.equal(output.parts[0].text, "fresh")
})
