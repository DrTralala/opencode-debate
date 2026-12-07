import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { createServer } from "../index.ts"
import { createAutomaticDebatePlugin, automaticParticipantAgentName } from "../src/auto-debate/plugin.ts"
import type { DebateRegistry } from "../src/participants.ts"
import type { Owner, Rule } from "../src/auto-debate/types.ts"
import { privateOwnerKey } from "../src/auto-debate/private-store.ts"

type RecordValue = Record<string, unknown>

const ownerA: Owner = { sessionID: "main-a", agent: "build", directory: "/automatic-debate-project" }
const ownerB: Owner = { sessionID: "main-b", agent: "build", directory: "/automatic-debate-project" }
const panel = ["one", "two", "three"] as const
const transcriptDate = new Date().toISOString().slice(0, 10)
const registry: DebateRegistry = {
  participants: panel.map((agent) => ({ agent, description: `Participant ${agent}`, model: `fake/${agent}`,
    ...(agent === "one" ? { variant: "careful" } : {}) })),
  sets: { default: panel },
  defaultSet: "default",
}
const brief = {
  question: "Which option is safer?",
  objective: "Choose a safe option",
  facts: ["The system is shared."],
  assumptions: [],
  constraints: ["Do not lose existing data."],
  alternatives: ["A", "B"],
  uncertainty: "Failure behaviour is not known.",
  neededOutcome: "A recommendation",
}

function automaticTranscriptPath(question: string): string {
  const slug = question.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "")
  return `docs/debates/auto-${transcriptDate}-${slug}.md`
}

function response(data: unknown) { return { data } }
function clone<T>(value: T): T { return structuredClone(value) }

const temporaryStateRoots: string[] = []
after(() => {
  for (const root of temporaryStateRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fakeInput(directory = ownerA.directory, voteToStop = true, replies?: Promise<void>) {
  const projectID = "automatic-debate-project"
  const stateRoot = mkdtempSync(join(tmpdir(), "opencode-debate-plugin-"))
  temporaryStateRoots.push(stateRoot)
  const sessions = new Map<string, RecordValue>()
  const histories = new Map<string, RecordValue[]>()
  const calls: { method: string; id?: string; agent?: string; title?: string }[] = []
  let nextSession = 0
  let participantCalls = 0
  const addOwner = (owner: Owner) => sessions.set(owner.sessionID, {
    id: owner.sessionID,
    projectID,
    directory: owner.directory,
    agent: owner.agent,
    model: { providerID: "fake", id: "main-model" },
    permission: [],
    metadata: {},
  })
  addOwner({ ...ownerA, directory })
  addOwner({ ...ownerB, directory })
  addOwner({ sessionID: "main-research", agent: "research-primary", directory })
  addOwner({ sessionID: "manual-coordinator", agent: "debate", directory })
  addOwner({ sessionID: "specialist-session", agent: "reviewer", directory })
  addOwner({ sessionID: "hidden-main-session", agent: "hidden_system", directory })
  const status: Record<string, { type: string }> = {}
  const session = {
    get: async (request: { path: { id: string } }) => {
      const value = sessions.get(request.path.id)
      calls.push({ method: "session.get", id: request.path.id })
      return value ? response(clone(value)) : { error: { name: "NotFoundError" }, response: new Response(null, { status: 404 }) }
    },
    children: async (request: { path: { id: string } }) => response([...sessions.values()]
      .filter((value) => value.parentID === request.path.id).map(clone)),
    create: async (request: { query?: RecordValue; body: RecordValue }) => {
      const body = request.body
      const id = `child-${++nextSession}`
      const value = { ...clone(body), id, projectID, directory }
      sessions.set(id, value)
      histories.set(id, [])
      calls.push({ method: "session.create", id, agent: String(body.agent), title: String(body.title ?? "") })
      if (String(body.title ?? "").startsWith("Automatic debate participant:")) participantCalls++
      return response(clone(value))
    },
    status: async () => response({
      ...Object.fromEntries([...sessions.keys()].map((id) => [id, status[id] ?? { type: "idle" }])),
    }),
    messages: async (request: { path: { id: string } }) => response(clone(histories.get(request.path.id) ?? [])),
    message: async (request: { path: { id: string; messageID: string } }) => {
      const found = histories.get(request.path.id)?.find((value) => (value.info as RecordValue).id === request.path.messageID)
      return found ? response(clone(found)) : {
        error: { name: "NotFoundError" },
        response: new Response(null, { status: 404 }),
      }
    },
    prompt: async (request: { path: { id: string }; body: RecordValue }) => {
      const body = request.body
      const messageID = String(body.messageID)
      const parts = body.parts as RecordValue[]
      const user = {
        info: {
          id: messageID,
          sessionID: request.path.id,
          role: "user",
          agent: body.agent,
          model: { ...(body.model as RecordValue), ...(body.variant === undefined ? {} : { variant: body.variant }) },
          ...(body.variant === undefined ? {} : { variant: body.variant }),
          time: { created: 1 },
        },
        parts: parts.map((part, index) => ({ ...clone(part), id: `${messageID}-part-${index}`,
          sessionID: request.path.id, messageID })),
      }
      const history = histories.get(request.path.id) ?? []
      histories.set(request.path.id, history)
      history.push(user)
      if (body.noReply === true) return response(clone(user))

      participantCalls++
      if (replies) await replies
      const text = String(parts[0]?.text ?? "")
      const roundOne = text.includes("Response schema: round1")
      const answer = roundOne
        ? JSON.stringify({ turn: "Independent finding" })
        : JSON.stringify({ turn: voteToStop ? "Converged finding" : "Still disputed", consensus_reached: voteToStop, recommend_stopping: voteToStop })
      const assistantID = `assistant-${messageID}`
      const assistant = {
        info: {
          id: assistantID,
          sessionID: request.path.id,
          role: "assistant",
          parentID: messageID,
          time: { created: 2, completed: 3 },
          finish: "stop",
        },
        parts: [{ id: `${assistantID}-part`, sessionID: request.path.id, messageID: assistantID,
          type: "text", text: answer }],
      }
      history.push(assistant)
      return response(clone(assistant))
    },
    promptAsync: async (request: { path: { id: string }; body: RecordValue }) => {
      const body = request.body
      const messageID = String(body.messageID)
      const parts = body.parts as RecordValue[]
      const history = histories.get(request.path.id) ?? []
      histories.set(request.path.id, history)
      history.push({
        info: { id: messageID, sessionID: request.path.id, role: "user", agent: body.agent,
          model: body.model, time: { created: 4 } },
        parts: parts.map((part, index) => ({ ...clone(part), id: `${messageID}-part-${index}`,
          sessionID: request.path.id, messageID })),
      })
      calls.push({ method: "session.promptAsync", id: request.path.id, agent: String(body.agent) })
      return response(undefined)
    },
    abort: async (request: { path: { id: string } }) => {
      calls.push({ method: "session.abort", id: request.path.id })
      return response(true)
    },
  }
  const agents = [
    { name: "build", mode: "primary", permission: [] },
    { name: "plan", mode: "primary", permission: [] },
    { name: "research-primary", mode: "all", permission: [] },
    { name: "debate", mode: "primary", permission: [] },
    { name: "reviewer", mode: "subagent", permission: [] },
    { name: "hidden_system", mode: "primary", permission: [] },
    ...panel.map((agent) => ({ name: automaticParticipantAgentName(agent), mode: "subagent", permission: [] })),
  ]
  const input = {
    client: {
      session,
      app: { agents: async () => response(agents) },
      path: { get: async () => response({ state: stateRoot, config: join(stateRoot, "config"),
        worktree: directory, directory }) },
    },
    project: { id: projectID },
    directory,
    worktree: directory,
  } as unknown as PluginInput
  return { input, sessions, histories, calls, agents, stateRoot, projectID,
    participantCalls: () => participantCalls }
}

async function privateRevision(fake: ReturnType<typeof fakeInput>, owner: Owner = ownerA, revision = 1) {
  const file = join(fake.stateRoot, "opencode-debate", privateOwnerKey(fake.projectID, owner),
    `${String(revision).padStart(16, "0")}.json`)
  const envelope = JSON.parse(await readFile(file, "utf8")) as { payload: string }
  return JSON.parse(envelope.payload) as RecordValue
}

function enabledRegistry(): DebateRegistry {
  return { ...registry, autoDebate: { enabled: true, maxRounds: 3, persistTranscripts: false } }
}

function configFixture() {
  return {
    permission: {},
    agent: {
      build: { mode: "primary", permission: {} },
      plan: { mode: "primary", permission: {} },
      "research-primary": { mode: "all", permission: {} },
      debate: { mode: "primary", hidden: true, permission: {} },
      reviewer: { mode: "subagent", permission: {} },
      hidden_system: { mode: "primary", hidden: true, permission: {} },
    },
    command: {},
  }
}

async function makePlugin(value: DebateRegistry = registry, directory = ownerA.directory, voteToStop = true, replies?: Promise<void>) {
  const fake = fakeInput(directory, voteToStop, replies)
  const hooks = await createAutomaticDebatePlugin(value)(fake.input)
  const config = configFixture()
  await hooks.config?.(config as never)
  return { ...fake, hooks, config }
}

function toolContext(owner: Owner) {
  return {
    sessionID: owner.sessionID,
    agent: owner.agent,
    directory: owner.directory,
    worktree: owner.directory,
    messageID: "message-1",
    abort: new AbortController().signal,
    metadata() {},
    ask: async () => {},
  }
}

function currentNativeInvocation(fake: ReturnType<typeof fakeInput>, args: RecordValue, suffix = "first") {
  const messageID = `native-assistant-${suffix}`
  const callID = `native-call-${suffix}`
  const part = { id: `native-part-${suffix}`, sessionID: ownerA.sessionID, messageID,
    type: "tool", tool: "auto_debate", callID, state: { status: "running", input: args, time: { start: 2 } } }
  const history = fake.histories.get(ownerA.sessionID) ?? []
  history.push({ info: { id: messageID, sessionID: ownerA.sessionID, role: "assistant", agent: ownerA.agent,
    parentID: "native-user", time: { created: 1 } }, parts: [part] })
  fake.histories.set(ownerA.sessionID, history)
  return { ...toolContext(ownerA), messageID, callID }
}

function finishNativeRefusal(fake: ReturnType<typeof fakeInput>, context: ReturnType<typeof currentNativeInvocation>) {
  const message = fake.histories.get(ownerA.sessionID)!.find((message) => (message.info as RecordValue).id === context.messageID)!
  const info = message.info as RecordValue
  info.time = { ...(info.time as RecordValue), completed: 4 }
  const part = (message.parts as RecordValue[]).find((part) => part.callID === context.callID)!
  part.state = { ...(part.state as RecordValue), status: "error", error: "The user rejected permission to use this specific tool call.",
    time: { start: 2, end: 3 } }
  return { message, part }
}

function outputText(output: unknown): string {
  if (typeof output === "string") return output
  assert.ok(output && typeof output === "object" && "output" in output)
  return String((output as { output: unknown }).output)
}

async function execute(hooks: Hooks, args: RecordValue, owner: Owner = ownerA): Promise<unknown> {
  const definition = hooks.tool?.auto_debate
  assert.ok(definition, "auto_debate tool is registered")
  return definition.execute(args, toolContext(owner))
}

async function waitFor<T>(read: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const value = await read()
    if (predicate(value)) return value
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("Timed out waiting for automatic-debate state")
}

test("automatic set registers and starts only its private participants without changing manual sets", async () => {
  const selected: DebateRegistry = {
    ...enabledRegistry(),
    participants: [...registry.participants,
      { agent: "four", description: "Fourth", model: "fake/four", variant: "careful" }],
    sets: { ...registry.sets, alternate: ["four", "two", "one"] },
    autoDebate: { enabled: true, maxRounds: 3, persistTranscripts: false, set: "alternate" },
  }
  const fake = await makePlugin(selected)
  fake.agents.push({ name: automaticParticipantAgentName("four"), mode: "subagent", permission: [] })
  try {
    const agents = fake.config.agent as Record<string, RecordValue>
    assert.equal(agents[automaticParticipantAgentName("four")]?.model, "fake/four")
    assert.equal(agents[automaticParticipantAgentName("four")]?.variant, "careful")
    assert.equal(agents[automaticParticipantAgentName("three")], undefined)
    const args = { action: "start", brief }
    const context = currentNativeInvocation(fake, args)
    await fake.hooks["tool.execute.before"]?.({ tool: "auto_debate", sessionID: ownerA.sessionID, callID: context.callID }, { args })
    const result = JSON.parse(outputText(await fake.hooks.tool!.auto_debate.execute(args, context)))
    await waitFor(async () => JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: result.discussion.id }))),
      (value) => value.discussion.status === "awaiting-evaluation")
    assert.deepEqual(result.discussion.participants, ["four", "two", "one"])
    const children = [...fake.sessions.values()].filter((session) => String(session.title).startsWith("Automatic debate participant:"))
    assert.equal(children.length, 3)
    for (const [index, name] of ["four", "two", "one"].entries()) {
      assert.equal(children[index].parentID, ownerA.sessionID)
      const history = fake.histories.get(String(children[index].id))!
      const prompt = history.find((message) => (message.info as RecordValue).role === "user")!
      assert.equal((prompt.info as RecordValue).agent, automaticParticipantAgentName(name))
      if (name === "four") assert.deepEqual((prompt.info as RecordValue).model,
        { providerID: "fake", modelID: "four", variant: "careful" })
    }
    assert.deepEqual(selected.sets.default, ["one", "two", "three"])
    assert.deepEqual(selected.sets.alternate, ["four", "two", "one"])
    assert.equal(selected.defaultSet, "default")
  } finally { await fake.hooks.dispose?.() }
})

test("automatic debate is disabled by default and a start makes no participant or transcript work", async () => {
  const { hooks, participantCalls, calls } = await makePlugin()
  await assert.rejects(execute(hooks, { action: "start", brief }), /disabled/i)

  assert.equal(participantCalls(), 0)
  assert.equal(calls.some((call) => call.method === "session.create" && call.title?.startsWith("Automatic debate participant:")), false)
  assert.equal(calls.some((call) => call.method === "session.promptAsync"), false)
})

test("eligible main agents receive uncertainty-trigger guidance through the permission-scoped tool description", async () => {
  const { hooks, config } = await makePlugin()
  const definition = hooks.tool?.auto_debate
  assert.ok(definition)
  assert.match(definition.description, /material uncertainty/i)
  assert.match(definition.description, /independent specialist/i)
  assert.match(definition.description, /do not enable/i)
  assert.match(definition.description, /evaluat/i)
  assert.match(definition.description, /discussion-wide.*round budget/i)
  assert.match(definition.description, /act if supported or report-unresolved/i)
  assert.match(definition.description, /same, rephrased, or subdivided/i)
  assert.match(definition.description, /unrelated material decision/i)
  assert.equal((config.permission as RecordValue).auto_debate, "deny")
  assert.equal(((config.agent as Record<string, RecordValue>).build.permission as RecordValue).auto_debate, "allow")
  assert.equal((((config.agent as Record<string, RecordValue>).reviewer.permission as RecordValue).auto_debate), "deny")
  assert.equal((((config.agent as Record<string, RecordValue>).hidden_system.permission as RecordValue).auto_debate), "deny")

  const freshMainSystem = { system: [] as string[] }
  await hooks["experimental.chat.system.transform"]!({ sessionID: ownerA.sessionID, model: {} as never }, freshMainSystem)
  assert.deepEqual(freshMainSystem.system, [], "guidance must not be globally injected before a verified owner exists")
})

test("a custom rule replaces the default start criterion in both main-agent prompts", async () => {
  const prompt = "Debate incompatible APIs.\nSkip formatting changes."
  const value = enabledRegistry()
  const { hooks } = await makePlugin({ ...value, autoDebate: { ...value.autoDebate!, prompt } })
  try {
    const description = hooks.tool!.auto_debate.description
    assert.ok(description.startsWith(prompt))
    assert.doesNotMatch(description, /decision has material uncertainty/)
    assert.match(description, /Before starting, make a neutral brief/)

    await execute(hooks, { action: "start", brief })
    const output = { system: [] as string[] }
    await hooks["experimental.chat.system.transform"]!({ sessionID: ownerA.sessionID, model: {} as never }, output)
    const system = output.system.join("\n")
    assert.ok(system.includes(prompt))
    assert.doesNotMatch(system, /Start only when the question has material uncertainty/)
    assert.match(system, /Write a neutral brief/)
  } finally { await hooks.dispose?.() }
})

test("plugin config uses its supplied agent modes without a re-entrant native agent lookup", async () => {
  const fake = fakeInput()
  const app = (fake.input as unknown as { client: { app: { agents: (...args: never[]) => Promise<unknown> } } }).client.app
  const nativeAgents = app.agents.bind(app)
  let lookups = 0
  app.agents = (async (...args: never[]) => { lookups++; return nativeAgents(...args) }) as typeof app.agents
  const hooks = await createAutomaticDebatePlugin(registry)(fake.input)
  const config = configFixture()

  await hooks.config?.(config as never)

  assert.equal(lookups, 0, "the config hook must not call back into app.agents while OpenCode is resolving config")
  assert.equal(((config.agent as Record<string, RecordValue>).build.permission as RecordValue).auto_debate, "allow")
})

test("config enables native visible primary agents omitted from user agent settings", async () => {
  const fake = fakeInput()
  const hooks = await createAutomaticDebatePlugin(registry)(fake.input)
  const config = { permission: {}, agent: {}, command: {} }

  await hooks.config?.(config as never)

  const agents = config.agent as Record<string, RecordValue>
  assert.equal(agents.build.mode, "primary")
  assert.equal(agents.plan.mode, "primary")
  assert.equal((agents.build.permission as RecordValue).auto_debate, "allow")
  assert.equal((agents.plan.permission as RecordValue).auto_debate, "allow")
  assert.equal(agents.general, undefined, "the default subagent must not receive automatic-debate access")
})

test("debate-auto controls are exact, session-scoped, persisted, and do not dispatch", async () => {
  const { hooks, participantCalls, input, sessions, config } = await makePlugin()
  const commandConfig = (config.command as Record<string, RecordValue>)["debate-auto"]
  assert.ok(commandConfig)
  assert.equal(Object.hasOwn(commandConfig, "agent"), false, "the command must not switch the active agent")
  assert.equal((sessions.get(ownerA.sessionID) as RecordValue).agent, ownerA.agent)
  const before = hooks["command.execute.before"]
  assert.ok(before)
  const command = async (owner: Owner, arguments_: string, name = "debate-auto") => {
    const output: { parts: never[] } = { parts: [] }
    await before({ command: name, sessionID: owner.sessionID, arguments: arguments_ }, output as never)
    return output
  }

  const untouched = await command(ownerA, "on", "debate-auto-extra")
  assert.equal(untouched.parts.length, 0)

  const enabled = await command(ownerA, "on")
  const enabledText = JSON.stringify(enabled.parts)
  assert.match(enabledText, /enabled/i)
  assert.match(enabledText, /Do not start a debate just to answer this command\./)
  assert.equal((sessions.get(ownerA.sessionID) as RecordValue).agent, ownerA.agent)
  assert.match(JSON.stringify((await command(ownerA, "status")).parts), /enabled/i)
  assert.match(JSON.stringify((await command(ownerB, "status")).parts), /disabled/i)

  const restarted = await createAutomaticDebatePlugin(registry)(input)
  const restartedConfig = configFixture()
  await restarted.config?.(restartedConfig as never)
  const restartedOutput: { parts: never[] } = { parts: [] }
  await restarted["command.execute.before"]!({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: "status" }, restartedOutput as never)
  assert.match(JSON.stringify(restartedOutput.parts), /enabled/i, "the command mutation is durable before returning")

  assert.match(JSON.stringify((await command(ownerA, "off")).parts), /disabled/i)
  assert.match(JSON.stringify((await command(ownerA, "reset")).parts), /configured default/i)
  assert.equal((sessions.get(ownerA.sessionID) as RecordValue).agent, ownerA.agent)
  assert.equal(participantCalls(), 0)

  const malformed = await command(ownerA, "on extra")
  assert.match(JSON.stringify(malformed.parts), /Invalid automatic debate control command/)
  assert.match(JSON.stringify(malformed.parts), /Do not start a debate just to answer this command\./)

  for (const removed of ["storage status", "storage migrate", "storage delete-source"]) {
    const unavailable = await command(ownerA, removed)
    assert.match(JSON.stringify(unavailable.parts), /Invalid automatic debate control command/, removed)
  }
})

test("off and reset controls persist across plugin recreation without participant work", async () => {
  const fake = await makePlugin(enabledRegistry())
  const command = async (hooks: Hooks, action: string) => {
    const before = hooks["command.execute.before"]
    assert.ok(before)
    const output: { parts: never[] } = { parts: [] }
    await before({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: action }, output as never)
    return JSON.stringify(output.parts)
  }
  const newPlugin = async () => {
    const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
    const config = configFixture()
    await hooks.config?.(config as never)
    return hooks
  }

  assert.match(await command(fake.hooks, "off"), /disabled/i)
  const afterOff = await newPlugin()
  assert.match(await command(afterOff, "status"), /disabled/i, "off remains persisted in the same private checkpoint store")

  assert.match(await command(afterOff, "reset"), /configured default/i)
  const afterReset = await newPlugin()
  assert.match(await command(afterReset, "status"), /enabled/i, "reset removes the persisted override and restores the configured default")
  assert.equal(fake.participantCalls(), 0)
  assert.equal(fake.calls.some((call) => call.title?.startsWith("Automatic debate participant:")), false)
})

test("tool arguments are strict, native owner checks reject non-main sessions, and control actions do not dispatch", async () => {
  const { hooks, participantCalls } = await makePlugin()
  const definition = hooks.tool?.auto_debate
  assert.ok(definition)
  const briefSchema = definition.args.brief as unknown as { safeParse(value: unknown): { success: boolean } }
  assert.equal(briefSchema.safeParse({ ...brief, uncertainty: "" }).success, false)
  await assert.rejects(execute(hooks, { action: "start", brief: { ...brief, uncertainty: "" } }), /valid decision brief/i)
  await assert.rejects(execute(hooks, { action: "start" }), /missing|required|brief/i)
  await assert.rejects(execute(hooks, { action: "status", brief }), /irrelevant|unexpected|forbidden/i)
  await assert.rejects(execute(hooks, { action: "evaluate", discussion_id: "x", evaluation: {
    cycle: 1, conclusion: "x", caveats: [], rationale: "x", next: "act",
  }, feedback: "irrelevant" }), /unexpected|forbidden/i)
  await assert.rejects(execute(hooks, { action: "resume", discussion_id: "x", feedback: "x", reason: "obsolete" }), /unexpected|forbidden/i)
  await assert.rejects(execute(hooks, { action: "cancel", discussion_id: "x", reason: "explicit-stop", brief }), /unexpected|forbidden/i)
  await assert.rejects(execute(hooks, { action: "start", brief, surprise: true }), /unknown|unexpected|forbidden/i)
  await assert.rejects(execute(hooks, { action: "start", brief: { ...brief, surprise: true } }), /unknown|unexpected|forbidden/i)
  await assert.rejects(execute(hooks, { action: "status" }, { ...ownerA, sessionID: "manual-coordinator", agent: "debate" }), /owner|coordinator|main/i)
  await assert.rejects(execute(hooks, { action: "status" }, { ...ownerA, sessionID: "specialist-session", agent: "reviewer" }), /owner|primary|main/i)
  assert.equal(participantCalls(), 0)
})

test("direct tool calls reject a native child session and a hidden root agent", async () => {
  const { hooks, sessions, calls, participantCalls } = await makePlugin()
  const childID = "native-child-build"
  sessions.set(childID, {
    id: childID,
    projectID: "automatic-debate-project",
    directory: ownerA.directory,
    parentID: ownerA.sessionID,
    agent: "build",
    model: { providerID: "fake", id: "main-model" },
    permission: [],
    metadata: {},
  })

  await assert.rejects(execute(hooks, { action: "status" }, {
    sessionID: childID, agent: "build", directory: ownerA.directory,
  }), /root session|owner/i)
  await assert.rejects(execute(hooks, { action: "status" }, {
    sessionID: "hidden-main-session", agent: "hidden_system", directory: ownerA.directory,
  }), /permission-denied|visible main agent/i)

  assert.equal(participantCalls(), 0)
  assert.equal(calls.some((call) => call.method === "session.create"), false)
})

const coordinator = "waiting for debate findings"

test("pending yields without releasing participants or changing budget and reports ready findings without disclosing them", { timeout: 15000 }, async () => {
  const gate = Promise.withResolvers<void>()
  const { hooks, participantCalls, calls } = await makePlugin(enabledRegistry(), ownerA.directory, true, gate.promise)
  try {
    const start = JSON.parse(outputText(await execute(hooks, { action: "start", brief })))
    assert.match(start.guidance, /pending/)
    assert.match(hooks.tool!.auto_debate.description, /waiting for debate findings/)
    const compacted = { context: [] as string[] }
    await hooks["experimental.session.compacting"]!({ sessionID: ownerA.sessionID }, compacted)
    assert.match(compacted.context.join("\n"), /do not sleep or poll/i)
    const id = start.discussion.id
    const pending = { action: "pending", coordinator, discussion_id: id }
    const status = async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: id }))).discussion
    await waitFor(async () => participantCalls(), n => n === 6)
    await hooks["command.execute.before"]!({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: "off" }, { parts: [] } as never)
    const budget = (await status()).roundBudget
    for (let i = 0; i < 2; i++) assert.deepEqual(JSON.parse(outputText(await execute(hooks, pending))), {
      action: "pending", discussion_id: id, cycle: 1, status: "running", disposition: "yield",
    })
    assert.deepEqual((await status()).roundBudget, budget)
    assert.equal(participantCalls(), 6)
    assert.equal(calls.some(c => c.method === "session.promptAsync"), false)
    await assert.rejects(execute(hooks, pending, ownerB), /unknown|owner/i)
    gate.resolve()
    await waitFor(status, d => d.status === "awaiting-evaluation")
    assert.deepEqual(JSON.parse(outputText(await execute(hooks, pending))), {
      action: "pending", discussion_id: id, cycle: 1, status: "awaiting-evaluation", disposition: "inspect",
    })
    await execute(hooks, { action: "cancel", discussion_id: id, reason: "explicit-stop" })
    assert.equal(JSON.parse(outputText(await execute(hooks, pending))).disposition, "not-waiting")
  } finally { gate.resolve(); await hooks.dispose?.() }
})

test("pending requires one discussion and a fixed reason; other actions reject the marker field", async () => {
  const { hooks, sessions } = await makePlugin()
  const valid = { action: "pending", discussion_id: "existing", coordinator }
  try {
    for (const args of [{ action: "pending", coordinator }, { ...valid, discussion_id: " " }, { ...valid, discussion_id: "all" },
      { action: "pending", discussion_id: "existing" }, { ...valid, coordinator: "custom" }, { ...valid, brief }, { action: "status", coordinator }]) {
      await assert.rejects(execute(hooks, args), /discussion_id|coordinator|unexpected field/)
    }
    sessions.get(ownerA.sessionID)!.permission = [{ permission: "auto_debate", pattern: "pending", action: "deny" }]
    await assert.rejects(execute(hooks, valid), /denied/i)
  } finally { await hooks.dispose?.() }
})

test("manager-backed start, findings, evaluated resume after off, and owned cancellation work through the tool", async () => {
  const { hooks, participantCalls, sessions } = await makePlugin(enabledRegistry())
  const start = JSON.parse(outputText(await execute(hooks, { action: "start", brief }))) as RecordValue
  const started = start.discussion as RecordValue
  assert.equal(started.status, "running")
  assert.equal(started.cycle, 1)
  assert.deepEqual(started.roundBudget, { consumed: 0, limit: 3, remaining: 3, unlimited: false })
  assert.equal(started.maxRounds, undefined)
  assert.deepEqual(started.participants, panel)

  const completed = await waitFor(async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: started.id }))) as RecordValue,
    (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation")
  const result = completed.discussion as RecordValue
  const findings = result.canonicalFindings as RecordValue[]
  assert.equal(findings.length, 6)
  assert.equal((result.result as RecordValue).rounds, 2)
  assert.deepEqual(result.roundBudget, { consumed: 2, limit: 3, remaining: 1, unlimited: false })
  assert.ok(findings.every((turn) => typeof turn.text === "string"))

  const systemOutput = { system: [] as string[] }
  await hooks["experimental.chat.system.transform"]!({ sessionID: ownerA.sessionID, model: {} as never }, systemOutput)
  assert.match(systemOutput.system.join("\n"), /bounded evidence-gathering aid/)
  assert.match(systemOutput.system.join("\n"), new RegExp(String(started.id)))
  const privateSession = [...sessions.values()].find((session) =>
    typeof session.agent === "string" && session.agent.startsWith("opencode-debate-auto-"))!
  const privateSystem = { system: [] as string[] }
  await hooks["experimental.chat.system.transform"]!({ sessionID: String(privateSession.id), model: {} as never }, privateSystem)
  assert.deepEqual(privateSystem.system, [], "private participant sessions receive no main-agent instructions")

  const compacted = { context: [] as string[] }
  await hooks["experimental.session.compacting"]!({ sessionID: ownerA.sessionID }, compacted)
  assert.match(compacted.context.join("\n"), new RegExp(String(started.id)))
  assert.doesNotMatch(compacted.context.join("\n"), /Independent finding|Converged finding/)

  await execute(hooks, { action: "evaluate", discussion_id: started.id, evaluation: {
    cycle: 1,
    conclusion: "The findings support continuing.",
    caveats: ["One assumption remains."],
    rationale: "More focused evidence is useful.",
    next: "continue",
  } })
  const beforeOff = participantCalls()
  const control = hooks["command.execute.before"]
  assert.ok(control)
  const offOutput: { parts: unknown[] } = { parts: [] }
  await control({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: "off" }, offOutput as never)
  const resumed = JSON.parse(outputText(await execute(hooks, {
    action: "resume", discussion_id: started.id, feedback: "Check the changed assumption.",
  }))) as RecordValue
  assert.equal((resumed.discussion as RecordValue).cycle, 2)
  assert.match(String(resumed.guidance), /pending/)

  const secondCycle = await waitFor(async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: started.id }))) as RecordValue,
    (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation")
  assert.equal((secondCycle.discussion as RecordValue).cycle, 2)
  assert.equal(((secondCycle.discussion as RecordValue).result as RecordValue).rounds, 1)
  assert.ok(participantCalls() > beforeOff, "off does not prevent an evaluated continuation")

  const stopOutput: { parts: unknown[] } = { parts: [] }
  await control({ command: "debate-auto", sessionID: ownerB.sessionID, arguments: `stop ${started.id}` }, stopOutput as never)
  assert.match(JSON.stringify(stopOutput.parts), /Unknown discussion/)
  assert.equal(JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: started.id }))).discussion.status,
    "awaiting-evaluation", "another root session cannot stop this discussion")
  await assert.rejects(execute(hooks, { action: "cancel", discussion_id: started.id, reason: "explicit-stop" }, ownerB), /unknown|owner/i)
  const cancelled = JSON.parse(outputText(await execute(hooks, {
    action: "cancel", discussion_id: started.id, reason: "explicit-stop",
  }))) as RecordValue
  assert.equal((cancelled.discussion as RecordValue).status, "cancelled")
  assert.equal((cancelled.discussion as RecordValue).unconfirmedCancellation, undefined)
  assert.ok(participantCalls() <= 18, "manager retry attempts remain bounded by three rounds and one retry")
})

test("finite budget status and compaction context require a final action or unresolved report", async () => {
  const cappedRegistry: DebateRegistry = {
    ...enabledRegistry(),
    autoDebate: { enabled: true, maxRounds: 3, persistTranscripts: false },
  }
  const fake = await makePlugin(cappedRegistry, ownerA.directory, false)
  try {
    const started = JSON.parse(outputText(await execute(fake.hooks, { action: "start", brief }))).discussion as RecordValue
    const id = String(started.id)
    const awaiting = await waitFor(
      async () => JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: id }))) as RecordValue,
      (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation",
    )
    assert.deepEqual((awaiting.discussion as RecordValue).roundBudget,
      { consumed: 3, limit: 3, remaining: 0, unlimited: false })
    assert.equal((awaiting.discussion as RecordValue).maxRounds, undefined)

    const system = { system: [] as string[] }
    await fake.hooks["experimental.chat.system.transform"]!({ sessionID: ownerA.sessionID, model: {} as never }, system)
    const compacted = { context: [] as string[] }
    await fake.hooks["experimental.session.compacting"]!({ sessionID: ownerA.sessionID }, compacted)
    for (const text of [system.system.join("\n"), compacted.context.join("\n")]) {
      assert.match(text, /3 of 3 total rounds used/i)
      assert.match(text, /finite.*budget.*exhausted/i)
      assert.match(text, /final evaluation/i)
      assert.match(text, /act.*report-unresolved/i)
      assert.match(text, /report-unresolved.*remaining disagreement/i)
      assert.match(text, /same, rephrased, or subdivided/i)
      assert.doesNotMatch(text, /unlimited total budget/i)
    }

    const evaluation = (next: "act" | "investigate" | "continue" | "report-unresolved") => ({
      cycle: 1,
      conclusion: "The saved findings do not resolve the disagreement.",
      caveats: ["The evidence is incomplete."],
      rationale: "The finite discussion budget is exhausted.",
      next,
    })
    for (const next of ["investigate", "continue"] as const) {
      await assert.rejects(
        execute(fake.hooks, { action: "evaluate", discussion_id: id, evaluation: evaluation(next) }),
        /round budget.*exhausted.*act.*report-unresolved/i,
      )
    }
    const final = JSON.parse(outputText(await execute(fake.hooks, {
      action: "evaluate", discussion_id: id, evaluation: evaluation("report-unresolved"),
    }))) as RecordValue
    assert.equal((final.discussion as RecordValue).status, "resolved")

  } finally { await fake.hooks.dispose?.() }

  const actionFake = await makePlugin(cappedRegistry, ownerA.directory, false)
  try {
    const unrelatedBrief = {
      question: "Which team training cadence should we adopt?",
      objective: "Choose a sustainable staff training schedule",
      facts: ["Training can be weekly or monthly."],
      assumptions: [],
      constraints: ["Do not change release dates."],
      alternatives: ["weekly", "monthly"],
      uncertainty: "The effect on attendance is unclear.",
      neededOutcome: "A schedule recommendation",
    }
    const unrelated = JSON.parse(outputText(await execute(actionFake.hooks, {
      action: "start", brief: unrelatedBrief,
    }))).discussion as RecordValue
    const unrelatedID = String(unrelated.id)
    await waitFor(
      async () => JSON.parse(outputText(await execute(actionFake.hooks, {
        action: "status", discussion_id: unrelatedID,
      }))) as RecordValue,
      (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation",
    )
    const acted = JSON.parse(outputText(await execute(actionFake.hooks, {
      action: "evaluate", discussion_id: unrelatedID, evaluation: {
        cycle: 1, conclusion: "Adopt monthly training.", caveats: [],
        rationale: "The saved evidence supports this choice.", next: "act",
      },
    }))) as RecordValue
    assert.equal((acted.discussion as RecordValue).status, "resolved")
  } finally { await actionFake.hooks.dispose?.() }
})

test("unlimited status distinguishes evaluation checkpoints from a total round cap", async () => {
  const unlimitedRegistry: DebateRegistry = {
    ...enabledRegistry(),
    autoDebate: { enabled: true, maxRounds: 0, persistTranscripts: false },
  }
  const fake = await makePlugin(unlimitedRegistry)
  try {
    const started = JSON.parse(outputText(await execute(fake.hooks, { action: "start", brief }))).discussion as RecordValue
    const id = String(started.id)
    const awaiting = await waitFor(
      async () => JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: id }))) as RecordValue,
      (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation",
    )
    assert.deepEqual((awaiting.discussion as RecordValue).roundBudget,
      { consumed: 2, limit: 0, remaining: null, unlimited: true })

    const system = { system: [] as string[] }
    await fake.hooks["experimental.chat.system.transform"]!({ sessionID: ownerA.sessionID, model: {} as never }, system)
    const compacted = { context: [] as string[] }
    await fake.hooks["experimental.session.compacting"]!({ sessionID: ownerA.sessionID }, compacted)
    for (const text of [system.system.join("\n"), compacted.context.join("\n")]) {
      assert.match(text, /unlimited total budget/i)
      assert.match(text, /evaluation checkpoint after at most 3 rounds/i)
      assert.match(text, /not a hard total or cycle cap/i)
      assert.doesNotMatch(text, /budget.*exhausted/i)
    }

    const continued = JSON.parse(outputText(await execute(fake.hooks, {
      action: "evaluate", discussion_id: id, evaluation: {
        cycle: 1, conclusion: "Continue gathering evidence.", caveats: [],
        rationale: "The next evaluation checkpoint may resolve the remaining uncertainty.",
        next: "continue", feedback: "Recheck the remaining uncertainty.",
      },
    }))) as RecordValue
    assert.equal((continued.discussion as RecordValue).status, "paused")
  } finally { await fake.hooks.dispose?.() }
})

test("discussion-specific status retains the brief and findings after restart when transcripts are off", async () => {
  const fake = await makePlugin(enabledRegistry())
  const started = JSON.parse(outputText(await execute(fake.hooks, { action: "start", brief }))).discussion as RecordValue
  const id = String(started.id)
  await waitFor(
    async () => JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: id }))) as RecordValue,
    (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation",
  )
  await waitFor(async () => fake.calls, (calls) => calls.some((call) => call.method === "session.promptAsync"))
  await fake.hooks.dispose?.()

  const restarted = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
  await restarted.config?.(configFixture() as never)
  const output = JSON.parse(outputText(await execute(restarted, { action: "status", discussion_id: id }))) as RecordValue
  const discussion = output.discussion as RecordValue
  assert.equal(discussion.id, id)
  assert.deepEqual(discussion.brief, brief)
  assert.equal((discussion.results as RecordValue[]).length, 1)
  assert.equal(((discussion.results as RecordValue[])[0].turns as RecordValue[]).length, 6)
  assert.equal((discussion.participants as string[]).length, 3)
  assert.equal((discussion.participantDetails as RecordValue[]).length, 3)
  assert.equal((discussion.canonicalFindings as RecordValue[]).length, 6)
  assert.equal((discussion.result as RecordValue).rounds, 2)
  assert.equal(discussion.transcriptPath, undefined)
  assert.equal(existsSync(join(ownerA.directory, automaticTranscriptPath(brief.question))), false)
  await restarted.dispose?.()
})

test("status remains concise without an ID while targeted status retains retained audit details", async () => {
  const fake = await makePlugin(enabledRegistry())
  const started = JSON.parse(outputText(await execute(fake.hooks, { action: "start", brief }))).discussion as RecordValue
  const id = String(started.id)
  await waitFor(
    async () => JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: id }))) as RecordValue,
    (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation",
  )

  const listed = JSON.parse(outputText(await execute(fake.hooks, { action: "status" }))) as RecordValue
  const awaiting = (listed.discussions as RecordValue[])[0]
  assert.equal(awaiting.id, id)
  assert.equal((awaiting.canonicalFindings as RecordValue[]).length, 6)
  assert.equal((awaiting.result as RecordValue).rounds, 2)
  assert.deepEqual(awaiting.roundBudget, { consumed: 2, limit: 3, remaining: 1, unlimited: false })
  for (const key of ["brief", "results", "evaluations", "followups", "pendingTurns", "stopReasons", "failures",
    "participantDetails", "transcriptPath", "transcriptError"]) {
    assert.equal(Object.hasOwn(awaiting, key), false, `list summary must not expose ${key}`)
  }
  assert.equal(JSON.stringify(listed).includes(brief.question), false)

  const conclusion = "The findings support continuing."
  await execute(fake.hooks, { action: "evaluate", discussion_id: id, evaluation: {
    cycle: 1, conclusion, caveats: ["One assumption remains."], rationale: "More focused evidence is useful.", next: "continue",
  } })
  const concise = JSON.parse(outputText(await execute(fake.hooks, { action: "status" }))) as RecordValue
  const conciseDiscussion = (concise.discussions as RecordValue[])[0]
  assert.equal(conciseDiscussion.id, id)
  assert.equal(conciseDiscussion.status, "paused")
  assert.equal(conciseDiscussion.canonicalFindings, undefined)
  assert.equal(conciseDiscussion.result, undefined)
  const serialized = JSON.stringify(concise)
  assert.equal(serialized.includes(brief.question), false)
  assert.equal(serialized.includes("Independent finding"), false)
  assert.equal(serialized.includes("Converged finding"), false)
  assert.equal(serialized.includes(conclusion), false)

  const targeted = JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: id }))).discussion as RecordValue
  assert.equal(targeted.id, id)
  assert.equal(targeted.status, "paused")
  assert.equal(targeted.cycle, 1)
  assert.deepEqual(targeted.roundBudget, { consumed: 2, limit: 3, remaining: 1, unlimited: false })
  assert.equal(targeted.maxRounds, undefined)
  assert.deepEqual(targeted.participants, panel)
  assert.deepEqual(targeted.persistence, { enabled: false, outcome: "disabled" })
  assert.deepEqual(targeted.brief, brief)
  assert.equal((targeted.results as RecordValue[]).length, 1)
  assert.equal(((targeted.results as RecordValue[])[0].turns as RecordValue[]).length, 6)
  assert.equal((targeted.evaluations as RecordValue[]).length, 1)
  assert.equal(((targeted.evaluations as RecordValue[])[0].conclusion), conclusion)
  assert.deepEqual(targeted.followups, [])
  assert.deepEqual(targeted.pendingTurns, [])
  assert.deepEqual(targeted.stopReasons, ["unanimous-stop"])
  assert.deepEqual(targeted.failures, [])
  assert.deepEqual((targeted.participantDetails as RecordValue[]).map(({ agent }) => agent), panel)
  assert.deepEqual((targeted.participantDetails as RecordValue[]).map(({ model }) => model), ["fake/one", "fake/two", "fake/three"])
  assert.equal((targeted.participantDetails as RecordValue[])[0].variant, "careful")
  assert.ok((targeted.participantDetails as RecordValue[]).every(({ runtimeAgent }) =>
    String(runtimeAgent).startsWith("opencode-debate-auto-")))
  assert.equal(targeted.transcriptPath, undefined)
  await fake.hooks.dispose?.()
})

test("discussion-specific audit after restart reports a saved transcript", async () => {
  const projectDirectory = mkdtempSync(join(tmpdir(), "opencode-debate-transcript-"))
  temporaryStateRoots.push(projectDirectory)
  const transcriptRegistry: DebateRegistry = {
    ...registry,
    autoDebate: { enabled: true, maxRounds: 3, persistTranscripts: true },
  }
  const fake = await makePlugin(transcriptRegistry, projectDirectory)
  const owner = { ...ownerA, directory: projectDirectory }
  const started = JSON.parse(outputText(await execute(fake.hooks, { action: "start", brief }, owner))).discussion as RecordValue
  const id = String(started.id)
  await waitFor(
    async () => JSON.parse(outputText(await execute(fake.hooks, { action: "status", discussion_id: id }, owner))) as RecordValue,
    (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation",
  )
  const transcriptPath = automaticTranscriptPath(brief.question)
  assert.equal(existsSync(join(projectDirectory, transcriptPath)), true)
  await waitFor(async () => fake.calls, (calls) => calls.some((call) => call.method === "session.promptAsync"))
  await fake.hooks.dispose?.()

  const restarted = await createAutomaticDebatePlugin(transcriptRegistry)(fake.input)
  await restarted.config?.(configFixture() as never)
  const discussion = JSON.parse(outputText(await execute(restarted, { action: "status", discussion_id: id }, owner))).discussion as RecordValue
  assert.equal(discussion.id, id)
  assert.deepEqual(discussion.brief, brief)
  assert.equal((discussion.results as RecordValue[]).length, 1)
  assert.equal(((discussion.results as RecordValue[])[0].turns as RecordValue[]).length, 6)
  assert.equal((discussion.participants as string[]).length, 3)
  assert.equal((discussion.participantDetails as RecordValue[]).length, 3)
  assert.equal((discussion.canonicalFindings as RecordValue[]).length, 6)
  assert.equal((discussion.result as RecordValue).rounds, 2)
  assert.equal(discussion.transcriptPath, transcriptPath)
  assert.deepEqual(discussion.persistence, { enabled: true, outcome: "saved", path: transcriptPath })
  assert.equal(existsSync(join(projectDirectory, transcriptPath)), true)
  await restarted.dispose?.()
})

test("same-owner /debate-auto stop cancels its saved discussion", async () => {
  const { hooks } = await makePlugin(enabledRegistry())
  const started = JSON.parse(outputText(await execute(hooks, { action: "start", brief }))).discussion as RecordValue
  await waitFor(async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: started.id }))) as RecordValue,
    (value) => (value.discussion as RecordValue | undefined)?.status === "awaiting-evaluation")

  const output: { parts: unknown[] } = { parts: [] }
  await hooks["command.execute.before"]!({
    command: "debate-auto", sessionID: ownerA.sessionID, arguments: `stop ${started.id}`,
  }, output as never)
  assert.match(JSON.stringify(output.parts), /cancelled/)
  assert.match(JSON.stringify(output.parts), /cessations confirmed/)
  const saved = JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: started.id }))) as RecordValue
  assert.equal((saved.discussion as RecordValue).status, "cancelled")
})

test("the user command hook stop all cancels two owned discussions and preserves another root's panel", async () => {
  const { hooks, calls } = await makePlugin(enabledRegistry())
  try {
    const first = JSON.parse(outputText(await execute(hooks, { action: "start", brief }))).discussion
    const second = JSON.parse(outputText(await execute(hooks, { action: "start", brief: { ...brief, question: "Second owned question" } }))).discussion
    const foreign = JSON.parse(outputText(await execute(hooks, { action: "start", brief }, ownerB))).discussion
    for (const [currentOwner, id] of [[ownerA, first.id], [ownerA, second.id], [ownerB, foreign.id]] as const) {
      await waitFor(async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: id }, currentOwner))),
        (value) => value.discussion.status === "awaiting-evaluation")
    }
    const output = { parts: [] }
    await hooks["command.execute.before"]!({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: "stop all" }, output)
    assert.match(JSON.stringify(output.parts), /cancelled/)
    assert.doesNotMatch(JSON.stringify(output.parts), /Unknown discussion|unavailable/)
    const owned = JSON.parse(outputText(await execute(hooks, { action: "status" }))).discussions
    assert.equal(owned.length, 2)
    assert.ok(owned.every((value: RecordValue) => value.status === "cancelled" && value.unconfirmedCancellation === undefined))
    assert.equal(JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: foreign.id }, ownerB))).discussion.status,
      "awaiting-evaluation")
    assert.equal(calls.filter((call) => call.method === "session.abort").length, 6)
  } finally { await hooks.dispose?.() }
})

test("only visible main agents receive the tool; private aliases are hidden, shell-denied, and Task-denied", async () => {
  const { hooks, config } = await makePlugin()
  const agents = config.agent as Record<string, RecordValue>
  assert.equal(agents.build.permission && (agents.build.permission as RecordValue).auto_debate, "allow")
  assert.equal((agents.debate.permission as RecordValue).auto_debate, "deny")
  assert.equal((agents.reviewer.permission as RecordValue).auto_debate, "deny")
  assert.equal((agents.hidden_system.permission as RecordValue).auto_debate, "deny")
  assert.equal((agents["research-primary"].permission as RecordValue).auto_debate, "allow")
  const researchStatus = JSON.parse(outputText(await execute(hooks, { action: "status" }, {
    sessionID: "main-research", agent: "research-primary", directory: ownerA.directory,
  }))) as RecordValue
  assert.equal(researchStatus.action, "status", "root identity is established from native session/agent evidence, not a hard-coded build agent")
  for (const participant of panel) {
    const alias = agents[automaticParticipantAgentName(participant)]
    assert.ok(alias)
    assert.equal(alias.hidden, true)
    assert.equal(alias.mode, "subagent")
    assert.equal(alias.model, `fake/${participant}`)
    assert.equal(alias.variant, participant === "one" ? "careful" : undefined)
    assert.equal((alias.permission as RecordValue).bash, "deny")
    assert.equal((alias.permission as RecordValue).task, "deny")
    assert.equal((alias.permission as RecordValue).auto_debate, "deny")
    assert.equal(((alias.permission as RecordValue).read as RecordValue)["*"], "allow")
    assert.equal(((alias.permission as RecordValue).read as RecordValue)["*.env"], "deny")
  }
  assert.equal((config.permission as RecordValue).auto_debate, "deny")
})

test("explicit root denial is not rewritten into an allow", async () => {
  const deniedRegistry = registry
  const fake = fakeInput()
  const hooks = await createAutomaticDebatePlugin(deniedRegistry)(fake.input)
  const config = configFixture()
  ;(config.agent.build.permission as RecordValue).auto_debate = "deny"
  await hooks.config?.(config as never)
  assert.equal((config.agent.build.permission as RecordValue).auto_debate, "deny")
  await assert.rejects(execute(hooks, { action: "status" }), /permission.*denied|denied.*permission/i)
})

test("an explicit owner-session tool denial remains effective after the agent-level allow", async () => {
  const fake = fakeInput()
  const root = fake.sessions.get(ownerA.sessionID)!
  root.permission = [{ permission: "auto_debate", pattern: "*", action: "deny" }]
  const app = (fake.input as unknown as { client: { app: { agents: (...args: never[]) => Promise<unknown> } } }).client.app
  const nativeAgents = app.agents.bind(app)
  app.agents = (async (...args: never[]) => {
    const result = await nativeAgents(...args) as { data: RecordValue[] }
    return { data: result.data.map((agent) => agent.name === "build"
      ? { ...agent, permission: [{ permission: "auto_debate", pattern: "*", action: "allow" }] }
      : agent) }
  }) as typeof app.agents
  const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
  await hooks.config?.(configFixture() as never)

  await assert.rejects(execute(hooks, { action: "status" }), /permission.*denied|denied.*permission/i)
})

test("native approval rejection precedes every automatic tool action and creates no child or dispatch", async () => {
  const fake = fakeInput()
  fake.agents.find((agent) => agent.name === "build")!.permission = [
    { permission: "auto_debate", pattern: "*", action: "deny" },
    { permission: "auto_debate", pattern: "*", action: "ask" },
  ] as never
  const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
  const config = configFixture()
  ;(config.agent.build.permission as RecordValue).auto_debate = "ask"
  await hooks.config?.(config as never)
  const requested: RecordValue[] = []
  const context = { ...toolContext(ownerA), ask: async (request: RecordValue) => {
    requested.push(request)
    throw new Error("Native approval rejected")
  } }
  const actions = [
    { action: "start", brief }, { action: "status" },
    { action: "pending", discussion_id: "existing", coordinator },
    { action: "evaluate", discussion_id: "existing", evaluation: {
      cycle: 1, conclusion: "Continue", caveats: [], rationale: "More evidence", next: "continue",
    } },
    { action: "resume", discussion_id: "existing", feedback: "Check the new fact" },
    { action: "cancel", discussion_id: "all", reason: "explicit-stop" },
  ]
  try {
    for (const args of actions) {
      await assert.rejects(hooks.tool!.auto_debate.execute(args, context), /Native approval rejected/)
    }
    assert.deepEqual(requested.map(({ permission, patterns, always }) => ({ permission, patterns, always })),
      ["start", "status", "pending", "evaluate", "resume", "cancel"].map((action) => ({
        permission: "auto_debate", patterns: [action], always: [action],
      })))
    assert.equal(fake.calls.some((call) => call.method === "session.create"), false)
    assert.equal(fake.participantCalls(), 0)
    assert.equal(fake.calls.some((call) => call.method === "session.promptAsync"), false)
  } finally { await hooks.dispose?.() }
})

test("full-plugin config preserves global and agent patterned restrictions and ordered wildcard permission names", async () => {
  const cases = [
    { global: { auto_debate: { "*": "deny" } }, agent: {}, want: "deny" },
    { global: {}, agent: { auto_debate: { "*": "deny" } }, want: "deny" },
    { global: { "auto_*": "deny" }, agent: {}, want: "deny" },
    { global: {}, agent: { "auto_?ebate": "deny" }, want: "deny" },
    { global: { auto_debate: "allow", "auto_*": "deny" }, agent: {}, want: "deny" },
    { global: { "auto_*": "deny", auto_debate: "ask" }, agent: {}, want: "ask" },
    { global: {}, agent: { auto_debate: "allow", "auto_*": "ask" }, want: "ask" },
    { global: { auto_debate: { "*": "ask" } }, agent: {}, want: "ask" },
    { global: {}, agent: { auto_debate: { "*": "ask" } }, want: "ask" },
    { global: { "auto_*": "deny" }, agent: { auto_debate: "allow" }, want: "deny" },
  ]
  for (const item of cases) {
    const fake = fakeInput()
    const hooks = await createServer(() => enabledRegistry())(fake.input)
    const config = configFixture()
    config.permission = item.global
    config.agent.build.permission = item.agent
    await hooks.config?.(config as never)
    const configured = (config.agent.build.permission as RecordValue).auto_debate
    const values = typeof configured === "string" ? [configured] : Object.values(configured as RecordValue)
    assert.ok(values.length > 0 && values.every((value) => value === item.want), JSON.stringify(item))
    assert.equal(fake.calls.length, 0)
  }
})

test("patterned permission denials match the action at each ordered native agent and session layer", async () => {
  for (const layer of ["agent", "session"] as const) {
    const fake = fakeInput()
    const rules: Rule[] = [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "auto_*", pattern: "st*", action: "deny" },
      { permission: "auto_?ebate", pattern: "status", action: "allow" },
    ]
    if (layer === "agent") fake.agents.find((agent) => agent.name === "build")!.permission = rules as never
    else fake.sessions.get(ownerA.sessionID)!.permission = rules
    const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
    await hooks.config?.(configFixture() as never)
    await assert.rejects(execute(hooks, { action: "start", brief }), /permission.*denied|denied.*permission/i, layer)
    const status = JSON.parse(outputText(await execute(hooks, { action: "status" })))
    assert.deepEqual(status.discussions, [], "later action-specific allows remain effective")
    assert.equal(fake.calls.some((call) => call.method === "session.create"), false)
    assert.equal(fake.participantCalls(), 0)
  }
})

test("config pattern order retains native action exceptions without a generated broad allow", async () => {
  const fake = fakeInput()
  const hooks = await createServer(() => enabledRegistry())(fake.input)
  const config = configFixture()
  config.permission = { "auto_*": { "*": "ask", "start *": "deny", status: "allow" } }
  config.agent.build.permission = { auto_debate: { resume: "deny" } }
  await hooks.config?.(config as never)
  const permission = (config.agent.build.permission as RecordValue).auto_debate as RecordValue
  assert.equal(typeof permission, "object")
  assert.equal(permission["*"], "ask")
  assert.equal(permission["start *"], "deny")
  assert.equal(permission.status, "allow")
  assert.equal(permission.resume, "deny")
})

test("config-enabled first native start and status initialise without a prior on command", async () => {
  for (const args of [{ action: "start", brief }, { action: "status" }]) {
    const fake = fakeInput()
    const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
    await hooks.config?.(configFixture() as never)
    const context = currentNativeInvocation(fake, args)
    await hooks["tool.execute.before"]?.({ tool: "auto_debate", sessionID: ownerA.sessionID, callID: context.callID }, { args })
    try {
      const result = JSON.parse(outputText(await hooks.tool!.auto_debate.execute(args, context)))
      assert.equal(result.action, args.action)
      const payload = await privateRevision(fake)
      const entries = (payload.runtimeProof as RecordValue).entries as RecordValue[]
      assert.deepEqual(entries[0], { kind: "owner-invocation-admitted",
        messageID: context.messageID, callID: context.callID, partID: "native-part-first" })
      assert.equal(fake.calls.some((call) => call.method === "session.create"
        && call.title === "Automatic debate recovery checkpoints v1"), false,
      "first status also seals initial private state before its invocation becomes history")
      if (args.action === "start") {
        const id = result.discussion.id
        await waitFor(async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: id }))),
          (value) => value.discussion.status === "awaiting-evaluation")
        assert.equal(fake.participantCalls(), 9, "three creates and six model prompts complete the first cycle")
      } else assert.equal(fake.participantCalls(), 0)
    } finally { await hooks.dispose?.() }
  }
})

test("first-use admission never exempts historical running parts or caller-only invocation strings", async () => {
  for (const evidence of ["historical-running", "unwitnessed", "different-call", "completed-message", "foreign-part"] as const) {
    const fake = fakeInput()
    const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
    await hooks.config?.(configFixture() as never)
    const args = { action: "start", brief }
    if (evidence === "historical-running") currentNativeInvocation(fake, args, "historical")
    const context = currentNativeInvocation(fake, args)
    if (evidence === "completed-message") (fake.histories.get(ownerA.sessionID)!.at(-1)!.info as RecordValue).time = { created: 1, completed: 3 }
    if (evidence === "foreign-part") (fake.histories.get(ownerA.sessionID)!.at(-1)!.parts as RecordValue[])[0].sessionID = ownerB.sessionID
    if (evidence !== "unwitnessed") await hooks["tool.execute.before"]?.({ tool: "auto_debate", sessionID: ownerA.sessionID,
      callID: evidence === "different-call" ? "unrelated-call" : context.callID }, { args })
    await assert.rejects(hooks.tool!.auto_debate.execute(args, context), /history|evidence|invocation|binding/i, evidence)
    const output = { parts: [] }
    await hooks["command.execute.before"]!({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: "on" }, output)
    assert.match(JSON.stringify(output.parts), /unconfirmed|evidence|history/i, "failed recovery must remain fail-closed")
    assert.equal(fake.calls.some((call) => call.method === "session.create"), false)
    assert.equal(fake.participantCalls(), 0)
  }
})

test("a host-witnessed first refusal allows a later approved start in the same retained runtime without pre-approval children", async () => {
  const fake = fakeInput()
  const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
  const config = configFixture()
  ;(config.agent.build.permission as RecordValue).auto_debate = "ask"
  await hooks.config?.(config as never)
  const args = { action: "start", brief }
  const first = currentNativeInvocation(fake, args, "refused")
  await hooks["tool.execute.before"]!({ tool: "auto_debate", sessionID: ownerA.sessionID, callID: first.callID }, { args })
  let approvals = 0
  try {
    await assert.rejects(hooks.tool!.auto_debate.execute(args, { ...first, ask: async () => { throw new Error("Approval refused") } }), /refused/)
    assert.equal(fake.calls.some((call) => call.method === "session.create"), false)
    assert.equal(fake.participantCalls(), 0)
    const refused = finishNativeRefusal(fake, first)
    // Exact host non-dispatch provenance, not recognition of an approval error string.
    ;(refused.part.state as RecordValue).error = "An arbitrary host-rendered refusal diagnostic"
    const second = currentNativeInvocation(fake, args, "approved")
    await hooks["tool.execute.before"]!({ tool: "auto_debate", sessionID: ownerA.sessionID, callID: second.callID }, { args })
    const result = JSON.parse(outputText(await hooks.tool!.auto_debate.execute(args, { ...second, ask: async () => { approvals++ } })))
    assert.equal(approvals, 1)
    assert.equal(result.discussion.status, "running")
    await waitFor(async () => JSON.parse(outputText(await execute(hooks, { action: "status", discussion_id: result.discussion.id }))),
      (value) => value.discussion.status === "awaiting-evaluation")
    assert.equal(fake.participantCalls(), 9)
  } finally { await hooks.dispose?.() }
})

test("refusal provenance does not initialise state or become a restart/history-string exemption", async () => {
  for (const damage of ["restart", "unwitnessed-error", "mismatched-hook", "completed-before-refusal", "foreign-before-refusal", "changed-call", "changed-input", "changed-start", "removed-part", "completed-instead-of-error", "true-prior-work"] as const) {
    const fake = fakeInput()
    const hooks = await createAutomaticDebatePlugin(enabledRegistry())(fake.input)
    await hooks.config?.(configFixture() as never)
    const args = { action: "start", brief }
    const first = currentNativeInvocation(fake, args, "refused-negative")
    const message = fake.histories.get(ownerA.sessionID)!.at(-1)!
    if (damage === "completed-before-refusal") (message.info as RecordValue).time = { created: 1, completed: 4 }
    if (damage === "foreign-before-refusal") (message.parts as RecordValue[])[0].sessionID = ownerB.sessionID
    if (damage !== "unwitnessed-error") await hooks["tool.execute.before"]!({ tool: "auto_debate", sessionID: ownerA.sessionID,
      callID: damage === "mismatched-hook" ? "other-native-hook-call" : first.callID }, { args })
    await assert.rejects(hooks.tool!.auto_debate.execute(args, { ...first, ask: async () => { throw new Error("Approval refused") } }))
    assert.equal(fake.calls.some((call) => call.method === "session.create"), false, damage)
    assert.equal(fake.participantCalls(), 0, damage)
    const refused = finishNativeRefusal(fake, first)
    if (damage === "changed-call") refused.part.callID = "borrowed-call"
    if (damage === "changed-input") (refused.part.state as RecordValue).input = { action: "resume", discussion_id: "untracked", feedback: "different work" }
    if (damage === "changed-start") (refused.part.state as RecordValue).time = { start: 99, end: 100 }
    if (damage === "removed-part") refused.message.parts = []
    if (damage === "completed-instead-of-error") (refused.part.state as RecordValue).status = "completed"
    if (damage === "true-prior-work") currentNativeInvocation(fake, args, "older-running-work")
    const active = damage === "restart" ? await createAutomaticDebatePlugin(enabledRegistry())(fake.input) : hooks
    if (active !== hooks) await active.config?.(configFixture() as never)
    const second = currentNativeInvocation(fake, args, "approved-negative")
    await active["tool.execute.before"]!({ tool: "auto_debate", sessionID: ownerA.sessionID, callID: second.callID }, { args })
    await assert.rejects(active.tool!.auto_debate.execute(args, second), /history|evidence|invocation|unconfirmed/i, damage)
    const output = { parts: [] }
    await active["command.execute.before"]!({ command: "debate-auto", sessionID: ownerA.sessionID, arguments: "on" }, output)
    assert.match(JSON.stringify(output.parts), /unconfirmed|evidence|history/i, "a failed recovery is never reset")
    assert.equal(fake.calls.some((call) => call.method === "session.create"), false, damage)
    assert.equal(fake.participantCalls(), 0, damage)
    await hooks.dispose?.()
    if (active !== hooks) await active.dispose?.()
  }
})

test("reserved private-agent names reject registry and configuration collisions", async () => {
  const reserved = "opencode-debate-auto-private"
  const badRegistry: DebateRegistry = {
    ...registry,
    participants: [...registry.participants, { agent: reserved, description: "Reserved", model: "fake/reserved" }],
  }
  assert.throws(() => createAutomaticDebatePlugin(badRegistry), /reserved prefix/i)

  const fake = fakeInput()
  const hooks = await createAutomaticDebatePlugin(registry)(fake.input)
  const config = configFixture()
  ;(config.agent as Record<string, unknown>)[reserved] = { mode: "subagent", permission: {} }
  assert.ok(hooks.config)
  await assert.rejects(hooks.config(config as never), /reserved prefix/i)
})
