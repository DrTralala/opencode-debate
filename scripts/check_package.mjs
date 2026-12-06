#!/usr/bin/env node
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

const expected = [
  "LICENSE",
  "README.md",
  "config.example.yaml",
  "dist/cli/scripts/generate_html.js",
  "dist/cli/scripts/render_markdown.mjs",
  "dist/cli/src/transcript-format.js",
  "index.ts",
  "package.json",
  "scripts/render_markdown.mjs",
  "src/auto-debate/audit.ts",
  "src/auto-debate/checkpoint.ts",
  "src/auto-debate/manager.ts",
  "src/auto-debate/opencode.ts",
  "src/auto-debate/plugin.ts",
  "src/auto-debate/private-store.ts",
  "src/auto-debate/prompts.ts",
  "src/auto-debate/state.ts",
  "src/auto-debate/storage.ts",
  "src/auto-debate/transcripts.ts",
  "src/auto-debate/types.ts",
  "src/auto-debate/validation.ts",
  "src/debate.ts",
  "src/manual-debate/checkpoint.ts",
  "src/manual-debate/command.ts",
  "src/manual-debate/job.ts",
  "src/manual-debate/manager.ts",
  "src/manual-debate/policy.ts",
  "src/manual-debate/permissions.ts",
  "src/manual-debate/plugin.ts",
  "src/manual-debate/preview-worker.ts",
  "src/manual-debate/preview.ts",
  "src/manual-debate/store.ts",
  "src/manual-debate/transcript.ts",
  "src/mini-debate/arguments.ts",
  "src/mini-debate/lifecycle.ts",
  "src/mini-debate/plugin.ts",
  "src/mini-debate/prompts.ts",
  "src/mini-debate/protocol.ts",
  "src/participants.ts",
  "src/response-formatter.ts",
  "src/response-parser.ts",
  "src/task-dispatch-guard.ts",
  "src/transcript-format.ts",
  "src/transcript-persistence.ts",
  "src/transcript-publication.ts",
].sort()

export function assertPackageFiles(paths) {
  assert.deepEqual([...paths].sort(), expected)
}

export function packageFilesFromReport(report) {
  const entries = Array.isArray(report) ? report : Object.values(report)
  assert.equal(entries.length, 1)
  assert.ok(Array.isArray(entries[0].files))
  return entries[0].files.map((file) => file.path)
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const output = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
  })
  const report = JSON.parse(output)
  assertPackageFiles(packageFilesFromReport(report))
  process.stdout.write("package contents: ok\n")
}

const isMain = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) main()
