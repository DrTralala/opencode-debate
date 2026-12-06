import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  FORMAT_DEBATE_RESPONSE_TOOL,
  ResponseFormatterPlugin,
  runResponseFormatter,
} from "../src/response-formatter.ts"
import { createServer } from "../index.ts"
import type { DebateRegistry } from "../src/participants.ts"

const TEST_REGISTRY: DebateRegistry = {
  participants: [
    { agent: "one", description: "One", model: "provider/one" },
    { agent: "two", description: "Two", model: "provider/two" },
    { agent: "three", description: "Three", model: "provider/three" },
  ],
  sets: { default: ["one", "two", "three"] },
  defaultSet: "default",
}

function finalMatchingAction(
  permission: Record<string, string>,
  toolName: string,
): string | undefined {
  let action: string | undefined
  for (const [pattern, candidate] of Object.entries(permission)) {
    if (pattern === "*" || pattern === toolName) action = candidate
  }
  return action
}

async function applyRuntimeConfig(config: any): Promise<any> {
  const hooks = await createServer(() => TEST_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)
  const configHook = hooks.config
  assert.ok(configHook)
  await configHook(config)
  return config
}

test("formatter returns Python-compatible canonical JSON", () => {
  assert.equal(
    runResponseFormatter('prefix {"turn":"line 1\\nline 2"} suffix', "round1"),
    '{"turn": "line 1\\nline 2"}',
  )
})

test("formatter accepts JSON whitespace outside strings", () => {
  assert.equal(
    runResponseFormatter('\n\t{\r\n "turn"\t:\n "whitespace"\r\n}\n', "round1"),
    '{"turn": "whitespace"}',
  )
})

test("formatter repairs literal control characters inside strings", () => {
  const turn = "line 1\nline 2\r\t\b\f\u0000\u0001\u001f"

  assert.equal(
    runResponseFormatter(`{"turn":"${turn}"}`, "round1"),
    `{"turn": ${JSON.stringify(turn)}}`,
  )
})

test("formatter preserves JSON escapes, turn whitespace, and default ASCII escaping", () => {
  const raw = String.raw`{"turn":"  line\nquote: \"yes\" slash: \\ nul: \u0000 — café  "}`
  assert.equal(
    runResponseFormatter(raw, "round1"),
    '{"turn": "  line\\nquote: \\"yes\\" slash: \\\\ nul: \\u0000 \\u2014 caf\\u00e9  "}',
  )
})

test("formatter validates both later-round statuses and preserves field order", () => {
  assert.equal(
    runResponseFormatter(
      'prefix {"turn":"refined position", "consensus_reached":false, "recommend_stopping":true} suffix',
      "round2",
    ),
    '{"turn": "refined position", "consensus_reached": false, "recommend_stopping": true}',
  )
})

test("formatter rejects duplicate object keys at every nesting level", () => {
  for (const [raw, schema, field] of [
    ['{"turn":"first","turn":"second"}', "round1", "turn"],
    ['{"turn":"later","consensus_reached":true,"consensus_reached":false,"recommend_stopping":true}', "round2", "consensus_reached"],
    ['{"turn":"later","consensus_reached":false,"recommend_stopping":true,"recommend_stopping":false}', "round2", "recommend_stopping"],
    ['{"turn":"valid","unused":{"x":1,"x":2}}', "round1", "x"],
  ] as const) {
    assert.throws(() => runResponseFormatter(raw, schema), new RegExp(`Duplicate JSON object key: ${field}`))
  }
})

test("formatter reports malformed JSON with line and column", () => {
  assert.throws(
    () => runResponseFormatter('prefix\n{\n  "turn": "missing comma"\n  "other": "value"\n}', "round1"),
    /format_response: Malformed JSON at line 3, column 3: Expecting ',' delimiter/,
  )
})

test("formatter propagates strict schema and value diagnostics", () => {
  assert.throws(
    () => runResponseFormatter('{"turn":""}', "round1"),
    /format_response: turn must be a non-empty string/,
  )
  assert.throws(
    () => runResponseFormatter('{"turn":"valid"}', "round2"),
    /missing required field\(s\): consensus_reached, recommend_stopping/,
  )
  assert.throws(
    () => runResponseFormatter('{"turn":"first round", "consensus_reached":true}', "round1"),
    /unexpected field\(s\): consensus_reached/,
  )
  assert.throws(
    () => runResponseFormatter('{"turn":"later", "consensus_reached":"false", "recommend_stopping":true}', "round2"),
    /consensus_reached must be a boolean/,
  )
  assert.throws(() => runResponseFormatter('{"turn":42}', "round1"), /turn must be a non-empty string/)
  assert.throws(() => runResponseFormatter('{"turn":"valid"}', "round3" as never), /schema must be round1 or round2/)
  assert.throws(() => runResponseFormatter("plain Markdown", "round1"), /Response does not contain a JSON object/)
  assert.throws(() => runResponseFormatter('{"turn":"first"} and {"turn":"second"}', "round1"), /Malformed JSON/)
  assert.throws(() => runResponseFormatter('{"turn"\u0000:"response"}', "round1"), /Malformed JSON/)
})

test("response formatter plugin registers an executable custom tool", async () => {
  const hooks = await ResponseFormatterPlugin({} as never)
  const formatter = hooks.tool?.[FORMAT_DEBATE_RESPONSE_TOOL]
  assert.ok(formatter)

  assert.equal(
    await formatter.execute({ response: '{"turn":"plugin"}', schema: "round1" }, {} as never),
    '{"turn": "plugin"}',
  )
})

test("project-local plugin bridge satisfies the OpenCode v1.17.13 file-plugin loader", () => {
  const pluginUrl = new URL("../.opencode/plugin/debate.ts", import.meta.url).href
  const script = [
    `const bridge = await import(${JSON.stringify(pluginUrl)})`,
    "const seen = new Set()",
    "const plugins = []",
    "for (const entry of Object.values(bridge)) {",
    "  if (seen.has(entry)) continue",
    "  seen.add(entry)",
    "  const plugin = typeof entry === 'function'",
    "    ? entry",
    "    : entry && typeof entry === 'object' && typeof entry.server === 'function'",
    "      ? entry.server",
    "      : undefined",
    "  if (!plugin) throw new TypeError('Plugin export is not a function')",
    "  plugins.push(plugin)",
    "}",
    "const input = {",
    "  client: { session: { messages: async () => ({data:[]}), get: async () => ({ data: { id: 'bridge-session', agent: 'build', directory: '/work' } }) } },",
    "  directory: '/work',",
    "  worktree: '/work',",
    "}",
    "const hooks = []",
    "for (const plugin of plugins) hooks.push(await plugin(input))",
    "if (!hooks.some((candidate) => candidate['command.execute.before'])) process.exit(1)",
    "if (!hooks.some((candidate) => candidate.tool?.format_debate_response)) process.exit(1)",
    "if (!hooks.some((candidate) => candidate.tool?.mini_debate)) process.exit(4)",
    "const config = {}",
    "for (const candidate of hooks) await candidate.config?.(config)",
    "if (config.command?.['mini-debate']?.template !== '$ARGUMENTS') process.exit(5)",
    "if (config.agent?.['opencode-debate-mini-debate-kimi']?.model !== 'commandcode/moonshotai/Kimi-K3.1-Pro') process.exit(6)",
    "const output = { parts: [{ type: 'text', text: '' }] }",
    "for (const candidate of hooks) await candidate['command.execute.before']?.({ command: 'mini-debate', sessionID: 'bridge-session', arguments: '--rounds 1 bridge topic' }, output)",
    "if (!String(output.parts[0]?.text).includes('BEGIN MINI_DEBATE_INVOCATION')) process.exit(7)",
    "const manualOutput = { parts: [{ type: 'text', text: '' }] }",
    "for (const candidate of hooks) await candidate['command.execute.before']?.({ command: 'debate', sessionID: 'bridge-session', arguments: 'topic' }, manualOutput)",
    "if (!String(manualOutput.parts[0]?.text).startsWith('Manual debate command ')) process.exit(8)",
    "if (!hooks.some(candidate => candidate.tool?.start_manual_debate && candidate['chat.message'])) process.exit(9)",
    "const guard = hooks.find((candidate) => candidate['tool.execute.before'])",
    "if (!guard) process.exit(1)",
    "  await guard['tool.execute.before']({ tool: 'task', sessionID: 'bridge-session', callID: 'unmarked' }, { args: { prompt: 'ordinary task', subagent_type: 'general' } })",
  ].join("\n")
  const xdg = mkdtempSync(join(tmpdir(), "opencode-debate-bridge-"))
  try {
    const configDir = join(xdg, "opencode", "opencode-debate")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, "config.yaml"),
      readFileSync(new URL("../config.example.yaml", import.meta.url), "utf8"),
    )
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "--eval", script],
      { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: xdg } },
    )
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  } finally {
    rmSync(xdg, { recursive: true, force: true })
  }
})

test("project-local bridge resolves the effective user registry and mirrors participant task rules", () => {
  const pluginUrl = new URL("../.opencode/plugin/debate.ts", import.meta.url).href
  const script = [
    `const bridge = await import(${JSON.stringify(pluginUrl)})`,
    "const plugin = Object.values(bridge).find((entry) => typeof entry === 'function')",
    "if (typeof plugin !== 'function') process.exit(1)",
    "const input = {",
    "  client: { session: { get: async () => ({ data: { id: 'local-session', agent: 'build', directory: '/work' } }) } },",
    "  directory: '/work',",
    "  worktree: '/work',",
    "}",
    "const hooks = await plugin(input)",
    "const config = {",
    "  permission: { task: { beta: 'deny' } },",
    "  agent: {",
    "    worker: { permission: { task: { alpha: 'ask', 'opencode-debate-mini-alpha': 'deny' } } },",
    "    reviewer: { permission: { task: { '*': 'allow', gamma: 'ask' } } },",
    "  },",
    "}",
    "await hooks.config(config)",
    "if (Object.hasOwn(config.agent, 'opencode-debate-mini-debate-kimi')) process.exit(10)",
    "if (Object.hasOwn(config.permission.task, 'opencode-debate-mini-alpha')) process.exit(11)",
    "if (config.agent?.['opencode-debate-mini-beta']?.model !== 'provider/beta') process.exit(12)",
    "if (config.agent?.['opencode-debate-mini-beta']?.variant !== 'high') process.exit(13)",
    "if (config.agent?.beta?.model !== 'provider/beta') process.exit(14)",
    "if (config.agent?.debate?.permission?.task?.beta !== 'allow') process.exit(15)",
    "if (config.permission?.task?.['opencode-debate-mini-beta'] !== 'deny') process.exit(16)",
    "if (config.agent?.worker?.permission?.task?.alpha !== 'deny') process.exit(17)",
    "if (config.agent?.worker?.permission?.task?.['opencode-debate-mini-alpha'] !== 'deny') process.exit(18)",
    "if (config.agent?.reviewer?.permission?.task?.['opencode-debate-mini-gamma'] !== 'ask') process.exit(19)",
    "const payloadOutput = { parts: [{ type: 'text', text: '' }] }",
    "await hooks['command.execute.before']({ command: 'mini-debate', sessionID: 'local-session', arguments: 'A topic' }, payloadOutput)",
    "const text = String(payloadOutput.parts[0]?.text)",
    "const match = /BEGIN MINI_DEBATE_INVOCATION [^\\n]+\\n([^\\n]+)\\nEND MINI_DEBATE_INVOCATION/.exec(text)",
    "if (!match) process.exit(20)",
    "const payload = JSON.parse(match[1])",
    "if (payload.participant !== 'opencode-debate-mini-beta') process.exit(21)",
    "if (payload.round_limit !== 7) process.exit(22)",
  ].join("\n")
  const xdg = mkdtempSync(join(tmpdir(), "opencode-debate-bridge-user-"))
  try {
    const configDir = join(xdg, "opencode", "opencode-debate")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "config.yaml"), [
      "version: 2",
      "participants:",
      "  alpha:",
      "    model: provider/alpha",
      "  beta:",
      "    model: provider/beta",
      "    variant: high",
      "  gamma:",
      "    model: provider/gamma",
      "sets:",
      "  default:",
      "    default: yes",
      "    participants: [alpha, beta, gamma]",
      "mini_debate:",
      "  participant: beta",
      "  max_rounds: 7",
      "",
    ].join("\n"))

    const result = spawnSync(
      process.execPath,
      ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module", "--eval", script],
      { encoding: "utf8", env: { ...process.env, XDG_CONFIG_HOME: xdg } },
    )
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  } finally {
    rmSync(xdg, { recursive: true, force: true })
  }
})

test("installed plugin server registers the response formatter tool", async () => {
  const hooks = await createServer(() => TEST_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)
  const formatter = hooks.tool?.[FORMAT_DEBATE_RESPONSE_TOOL]
  assert.ok(formatter)

  assert.equal(
    await formatter.execute({ response: '{"turn":"server"}', schema: "round1" }, {} as never),
    '{"turn": "server"}',
  )
})

test("runtime permissions allow only the debate coordinator to format responses", async () => {
  const hooks = await createServer(() => TEST_REGISTRY)({
    client: { app: { log: async () => ({ data: true }) } },
    directory: "/tmp/project",
    worktree: "/tmp/project",
  } as never)
  const configHook = hooks.config
  assert.ok(configHook)
  const config: any = {
    permission: {
      read: "allow",
      [FORMAT_DEBATE_RESPONSE_TOOL]: "allow",
    },
    agent: {
      build: {
        permission: {
          edit: "allow",
          [FORMAT_DEBATE_RESPONSE_TOOL]: "allow",
        },
      },
      reviewer: { permission: "allow" },
    },
  }

  await configHook(config)

  assert.equal(config.permission[FORMAT_DEBATE_RESPONSE_TOOL], "deny")
  assert.equal(config.agent.build.permission[FORMAT_DEBATE_RESPONSE_TOOL], "deny")
  assert.equal(config.agent.reviewer.permission[FORMAT_DEBATE_RESPONSE_TOOL], "deny")
  assert.equal(config.agent.debate.permission[FORMAT_DEBATE_RESPONSE_TOOL], "allow")
  for (const participant of TEST_REGISTRY.participants) {
    assert.equal(config.agent[participant.agent].permission[FORMAT_DEBATE_RESPONSE_TOOL], "deny")
  }
})

test("global formatter denial is the final matching permission after a wildcard allow", async () => {
  const config = await applyRuntimeConfig({
    permission: {
      [FORMAT_DEBATE_RESPONSE_TOOL]: "allow",
      "*": "allow",
    },
  })

  assert.equal(
    finalMatchingAction(config.permission, FORMAT_DEBATE_RESPONSE_TOOL),
    "deny",
  )
})

test("non-coordinator formatter denial is the final matching permission after a wildcard allow", async () => {
  const config = await applyRuntimeConfig({
    agent: {
      build: {
        permission: {
          [FORMAT_DEBATE_RESPONSE_TOOL]: "allow",
          "*": "allow",
        },
      },
    },
  })

  assert.equal(
    finalMatchingAction(config.agent.build.permission, FORMAT_DEBATE_RESPONSE_TOOL),
    "deny",
  )
})

test("coordinator formatter allow remains the final matching permission", async () => {
  const config = await applyRuntimeConfig({})

  assert.equal(
    finalMatchingAction(config.agent.debate.permission, FORMAT_DEBATE_RESPONSE_TOOL),
    "allow",
  )
})
