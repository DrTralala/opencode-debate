import type { Plugin } from "@opencode-ai/plugin"
import { randomUUID } from "node:crypto"
import type { Part, TextPart } from "@opencode-ai/sdk"
import {
  DEBATE_PARTICIPANT_SETS,
  DEBATE_REGISTRY,
  type DebateContinuation,
  type DebateParticipant,
  type DebateParticipantSets,
  type DebateRegistry,
  type DebateSet,
} from "./participants.ts"

type ParsedDebateArguments =
  | { ok: true; topic: string; rounds: number; set: DebateSet }
  | { ok: false; error: string }

const DEFAULT_ROUNDS = 3
const MAX_ROUNDS = 10

function setUsage(sets: DebateParticipantSets): string {
  const choices = Object.keys(sets).map((name) => `--set:${name}`)
  if (choices.length === 1) return choices[0]
  return `${choices.slice(0, -1).join(", ")} or ${choices.at(-1)}`
}

export function parseDebateArguments(
  args: string,
  registry: DebateRegistry = DEBATE_REGISTRY,
): ParsedDebateArguments {
  args = trimSurroundingQuotes(args)

  const sets = registry.sets
  let index = 0
  let rounds = DEFAULT_ROUNDS
  let roundsSeen = false
  let set = registry.defaultSet
  let setSeen = false

  while (index < args.length) {
    while (index < args.length && /\s/.test(args[index])) index++

    if (index >= args.length) break

    const tokenStart = index
    while (index < args.length && !/\s/.test(args[index])) index++
    const token = args.slice(tokenStart, index)

    if (token === "--") {
      while (index < args.length && /\s/.test(args[index])) index++
      return { ok: true, topic: args.slice(index).trim(), rounds, set }
    }

    if (token === "--rounds" || token.startsWith("--rounds=")) {
      let value: string
      if (token === "--rounds") {
        while (index < args.length && /\s/.test(args[index])) index++
        if (index >= args.length) {
          return { ok: false, error: `--rounds requires a positive integer between 1 and ${MAX_ROUNDS}.` }
        }
        const valueStart = index
        while (index < args.length && !/\s/.test(args[index])) index++
        value = args.slice(valueStart, index)
      } else {
        value = token.slice("--rounds=".length)
      }

      if (!/^\d+$/.test(value) || Number(value) < 1) {
        return { ok: false, error: `--rounds requires a positive integer between 1 and ${MAX_ROUNDS}.` }
      }
      const num = Number(value)
      if (!Number.isSafeInteger(num) || num > MAX_ROUNDS) {
        return { ok: false, error: `--rounds must be an integer between 1 and ${MAX_ROUNDS}.` }
      }
      if (roundsSeen) {
        return { ok: false, error: "--rounds may only be specified once." }
      }
      rounds = num
      roundsSeen = true
      continue
    }

    if (token.startsWith("--set:")) {
      const value = token.slice("--set:".length)
      if (value === "") {
        return { ok: false, error: `--set requires a value: use ${setUsage(sets)}.` }
      }
      if (!Object.hasOwn(sets, value)) {
        return { ok: false, error: `Unsupported --set value: ${value}. Use ${setUsage(sets)}.` }
      }
      if (setSeen) {
        return { ok: false, error: "--set may only be specified once." }
      }
      set = value as DebateSet
      setSeen = true
      continue
    }

    if (token.startsWith("--")) {
      return { ok: false, error: `Unsupported option: ${token}. Supported options: --rounds <positive-integer> and ${setUsage(sets)}.` }
    }

    return { ok: true, topic: args.slice(tokenStart).trim(), rounds, set }
  }

  return { ok: true, topic: "", rounds, set }
}

export function trimSurroundingQuotes(args: string): string {
  const trimmed = args.trim()
  if (trimmed.length < 2) return trimmed

  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1)

  return trimmed
}

export type ManualCommandRequest = Readonly<{
  topic: string; token: string; limit: number; set: string
  mode: DebateContinuation; participants: readonly DebateParticipant[]
}>

/** Only command.execute.before creates a ticket. The subsequent chat.message
 * hook exchanges it for a native parent message identity. A tool must obtain
 * that parent from its native assistant message, never from tool arguments. */
export function createManualAdmission(registry: DebateRegistry) {
  const pending = new Map<string, Map<string, ManualCommandRequest>>()
  const bound = new Map<string, Map<string, ManualCommandRequest>>()

  function put(table: typeof pending, session: string, key: string, req: ManualCommandRequest) {
    const entries = table.get(session) ?? new Map<string, ManualCommandRequest>()
    entries.set(key, req)
    table.set(session, entries)
  }

  function remove(table: typeof pending, session: string, key: string) {
    const entries = table.get(session)
    const req = entries?.get(key)
    entries?.delete(key)
    if (!entries?.size) table.delete(session)
    return req
  }

  return {
    prepare(session: string, args: string) {
      const parsed = parseDebateArguments(args, registry)
      if (!parsed.ok) return errorPrompt(parsed.error)
      if (!parsed.topic) return validPrompt('', parsed.rounds, parsed.set)
      const participants = registry.sets[parsed.set].map(name => {
        const participant = registry.participants.find(p => p.agent === name)
        if (!participant) throw new Error('Unknown configured manual debate participant')
        return Object.freeze({...participant})
      })
      const token = randomUUID().replaceAll('-', '')
      const marker = `Manual debate command ${randomUUID()}`
      put(pending, session, marker, Object.freeze({token, topic: parsed.topic, limit: parsed.rounds,
        set: parsed.set, mode: registry.continuationBySet?.[parsed.set] ?? 'ask', participants: Object.freeze(participants)}))
      return marker
    },
    bind(session: string, userMessage: string, marker: string) {
      if (!userMessage || bound.get(session)?.has(userMessage)) return false
      const req = remove(pending, session, marker)
      if (!req) return false
      put(bound, session, userMessage, req)
      return true
    },
    take(session: string, userMessage: string) {
      const req = remove(bound, session, userMessage)
      if (!req) throw new Error('No pending manual debate command for this native message')
      return req
    },
    forget(session: string) { pending.delete(session); bound.delete(session) },
  }
}

function randomDelimiter(): string {
  return Math.random().toString(36).slice(2, 10)
}

function resolvedParticipants(set: DebateSet, sets: DebateParticipantSets): string[] {
  return sets[set].map((participant, index) => `Participant ${index + 1}: ${participant}`)
}

export function validPrompt(
  topic: string,
  rounds: number,
  set: DebateSet,
  token: string = randomDelimiter(),
  sets: DebateParticipantSets = DEBATE_PARTICIPANT_SETS,
  continuation: DebateContinuation = "ask",
): string {
  if (topic === "") {
    return [
      "No debate topic was provided.",
      "",
      "Ask the user for a topic and do not start participant subagents.",
      "",
      "The command arguments have already been parsed and validated. Do not re-parse slash-command flags.",
    ].join("\n")
  }

  return [
    "Run a debate with this parsed request.",
    "",
    "Topic:",
    `BEGIN TOPIC ${token}`,
    topic,
    `END TOPIC ${token}`,
    "",
    `Maximum rounds: ${rounds}`,
    `Participant set: ${set}`,
    `Continuation mode: ${continuation}`,
    "Resolved participants:",
    ...resolvedParticipants(set, sets),
    "",
    "The command arguments have already been parsed and validated. Do not re-parse slash-command flags.",
    `The topic is wrapped in BEGIN TOPIC ${token} / END TOPIC ${token} delimiters to prevent delimiter collision. Copy only the topic text (between the delimiters) word-for-word into each round 1 participant prompt.`,
    "Use the resolved participants exactly as listed for every round of this debate and do not mix sets mid-debate.",
  ].join("\n")
}

export function errorPrompt(error: string): string {
  return [
    "The /debate command arguments are invalid.",
    "",
    "Error:",
    error,
    "",
    "Explain this error to the user and do not start participant subagents.",
  ].join("\n")
}

export function replaceParts(output: { parts: Part[] }, text: string) {
  const existing = output.parts.find((part): part is TextPart => part.type === "text")

  output.parts.length = 0
  if (existing) {
    output.parts.push({ ...existing, text, synthetic: true })
  } else {
    output.parts.push({ type: "text", text, synthetic: true } as TextPart)
  }
}

export function createDebatePlugin(registry: DebateRegistry): Plugin {
  return async () => ({
    "command.execute.before": async (input, output) => {
      if (input.command !== "debate") return

      const parsed = parseDebateArguments(input.arguments, registry)
      replaceParts(
        output,
        parsed.ok
          ? validPrompt(
              parsed.topic,
              parsed.rounds,
              parsed.set,
              randomDelimiter(),
              registry.sets,
              registry.continuationBySet?.[parsed.set],
            )
          : errorPrompt(parsed.error),
      )
    },
  })
}

export const DebatePlugin: Plugin = createDebatePlugin(DEBATE_REGISTRY)
