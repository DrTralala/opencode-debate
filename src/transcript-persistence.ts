import { join, relative } from "node:path"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import { validateDated, validatePlaceholder } from "./transcript-format.ts"
import { publishTranscript } from "./transcript-publication.ts"

export const PERSIST_DEBATE_TRANSCRIPT_TOOL = "persist_debate_transcript"
const DATE_PLACEHOLDER = "<timestamp>"
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export type TranscriptPersistenceOptions = {
  directory?: string
  now?: () => Date
  lnExecutable?: string
  publicationBarrier?: string
  generationBarrier?: string
  postPublicationBarrier?: string
}

export type TranscriptPersistenceResult = {
  markdownPath: string
  htmlPath?: string
  generationError?: string
}

function utcDate(now: () => Date): string {
  const value = now()
  if (Number.isNaN(value.getTime())) throw new Error("Current date is invalid")
  return value.toISOString().slice(0, 10)
}

function validateSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error("slug must be lowercase kebab-case using letters, numbers, and single hyphens")
  }
}

export function persistDebateTranscript(
  markdown: string,
  slug: string,
  options: TranscriptPersistenceOptions = {},
): TranscriptPersistenceResult {
  const directory = options.directory ?? process.cwd()
  validateSlug(slug)
  const date = utcDate(options.now ?? (() => new Date()))
  try {
    validatePlaceholder(markdown)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/Missing required metadata: Date/u.test(message)) {
      throw new Error("Invalid canonical Markdown: Date placeholder must be the top-level Date metadata field")
    }
    throw new Error(`Invalid canonical Markdown: ${message}`)
  }
  const datedMarkdown = markdown.replace(
    `**Date:** ${DATE_PLACEHOLDER}`,
    `**Date:** ${date}`,
  )
  try {
    validateDated(datedMarkdown, date)
  } catch (error) {
    throw new Error(`Invalid canonical Markdown: ${error instanceof Error ? error.message : String(error)}`)
  }
  return publishTranscript(directory, date, slug, datedMarkdown, options)
}

function displayPath(path: string, directory: string): string {
  return relative(directory, path).replaceAll("\\", "/")
}

export function createTranscriptPersistenceTool(
  options: TranscriptPersistenceOptions = {},
): ToolDefinition {
  return tool({
    description: "Persist a validated debate transcript and generate its sibling HTML file.",
    args: {
      markdown: tool.schema.string().describe("Canonical Markdown transcript with a <timestamp> date placeholder."),
      slug: tool.schema.string().describe("Lowercase kebab-case transcript slug."),
    },
    async execute({ markdown, slug }, context) {
      const directory = options.directory ?? context.directory
      const result = persistDebateTranscript(markdown, slug, { ...options, directory })
      const lines = [`Markdown: ${displayPath(result.markdownPath, directory)}`]
      if (result.htmlPath) {
        lines.push(`HTML: ${displayPath(result.htmlPath, directory)}`)
      } else {
        lines.push(`HTML generation failed: ${result.generationError}`)
      }
      return lines.join("\n")
    },
  })
}
