import { tool, type Config, type Plugin, type ToolDefinition } from "@opencode-ai/plugin"
import {
  PERSIST_DEBATE_TRANSCRIPT_TOOL,
  createTranscriptPersistenceTool,
} from "./transcript-persistence.ts"
import { formatResponse, ResponseFormatError } from "./response-parser.ts"

export type DebateResponseSchema = "round1" | "round2"

export const FORMAT_DEBATE_RESPONSE_TOOL = "format_debate_response"

type PermissionAction = "allow" | "ask" | "deny"
type PermissionConfiguration = PermissionAction | Record<string, unknown>
const COORDINATOR_ONLY_TOOLS = [
  FORMAT_DEBATE_RESPONSE_TOOL,
  PERSIST_DEBATE_TRANSCRIPT_TOOL,
] as const

export function runResponseFormatter(
  response: string,
  schema: DebateResponseSchema,
): string {
  try {
    return formatResponse(response, schema)
  } catch (error) {
    if (error instanceof ResponseFormatError) {
      throw new Error(`format_response: ${error.message}`)
    }
    throw error
  }
}

export function createResponseFormatterTool(_moduleUrl: string = import.meta.url): ToolDefinition {
  return tool({
    description: "Validate and canonicalise a debate participant response.",
    args: {
      response: tool.schema.string().describe("Participant response text to validate and canonicalise."),
      schema: tool.schema.enum(["round1", "round2"]).describe("Debate response schema to enforce."),
    },
    async execute({ response, schema }) {
      return runResponseFormatter(response, schema)
    },
  })
}

function withCoordinatorToolPermissions(
  permission: PermissionConfiguration | undefined,
  action: PermissionAction,
): Record<string, unknown> {
  const normalised = typeof permission === "object" && permission !== null
    ? permission
    : permission === undefined
      ? {}
      : { "*": permission }
  return Object.fromEntries([
    ...Object.entries(normalised).filter(([key]) => !COORDINATOR_ONLY_TOOLS.includes(key as typeof COORDINATOR_ONLY_TOOLS[number])),
    ...COORDINATOR_ONLY_TOOLS.map((toolName) => [toolName, action] as const),
  ])
}

function configureCoordinatorToolPermissions(config: Config): void {
  config.permission = withCoordinatorToolPermissions(
    config.permission as PermissionConfiguration | undefined,
    "deny",
  ) as typeof config.permission

  for (const [agentName, agentConfig] of Object.entries(config.agent ?? {})) {
    if (agentConfig === undefined) continue
    agentConfig.permission = withCoordinatorToolPermissions(
      agentConfig.permission as PermissionConfiguration | undefined,
      agentName === "debate" ? "allow" : "deny",
    ) as typeof agentConfig.permission
  }
}

export const ResponseFormatterPlugin: Plugin = async () => ({
  tool: {
    [FORMAT_DEBATE_RESPONSE_TOOL]: createResponseFormatterTool(),
    [PERSIST_DEBATE_TRANSCRIPT_TOOL]: createTranscriptPersistenceTool(),
  },
  config: async (config) => {
    configureCoordinatorToolPermissions(config)
  },
})
