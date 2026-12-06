#!/usr/bin/env node
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { assertPackageFiles, packageFilesFromReport } from "./check_package.mjs"

function run(command, args, options) {
  try {
    return execFileSync(command, args, {
      ...options,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    })
  } catch (error) {
    const output = [error.stdout, error.stderr]
      .filter((value) => typeof value === "string" && value.trim() !== "")
      .join("\n")
    throw new Error(`${command} ${args.join(" ")} failed${output ? `:\n${output}` : ""}`)
  }
}

function transformInstalledPackage(packageDirectory) {
  for (const entry of readdirSync(packageDirectory, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue
    const sourcePath = join(packageDirectory, entry.name)
    if (entry.isSymbolicLink()) {
      throw new Error(`packed install unexpectedly contains a symlink: ${sourcePath}`)
    }
    if (entry.isDirectory()) {
      transformInstalledPackage(sourcePath)
      continue
    }
    if (!entry.isFile()) continue

    if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      const transformed = ts.transpileModule(readFileSync(sourcePath, "utf8"), {
        fileName: sourcePath,
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          target: ts.ScriptTarget.ESNext,
          rewriteRelativeImportExtensions: true,
        },
      })
      const errors = transformed.diagnostics?.filter((diagnostic) =>
        diagnostic.category === ts.DiagnosticCategory.Error,
      ) ?? []
      if (errors.length > 0) {
        const messages = errors.map((diagnostic) =>
          ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
        )
        throw new Error(`could not transform installed TypeScript ${sourcePath}: ${messages.join("; ")}`)
      }
      writeFileSync(sourcePath.replace(/\.ts$/u, ".js"), transformed.outputText)
    }
  }

}

function installedRuntimeSmoke() {
  return `
import assert from "node:assert/strict"
import { lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { join, relative, sep } from "node:path"
import plugin from "opencode-debate"

const project = process.cwd()
const installedPackage = join(project, "node_modules", "opencode-debate")
assert.equal(lstatSync(installedPackage).isSymbolicLink(), false, "the installer must extract the tarball, not link source")
assert.equal(realpathSync(installedPackage), installedPackage, "the installed package directory must be a real extracted directory")
assert.equal(plugin.id, "opencode-debate")
assert.equal(typeof plugin.server, "function")

const session = { id: "packed-smoke", agent: "build", directory: project }
const input = {
  client: {
    app: { log: async () => ({ data: true }) },
    session: {
      get: async ({ path }) => path.id === session.id ? { data: { ...session } } : { data: null },
    },
  },
  directory: project,
  worktree: project,
}
const hooks = await plugin.server(input)
try {
  const { createPreview } = await import('./node_modules/opencode-debate/src/manual-debate/preview.js')
  const draft = join(project, 'private-job')
  mkdirSync(draft, {mode:0o700})
  const rendered = Promise.withResolvers()
  const preview = await createPreview(draft, {topic:'Packed preview', participants:['one','two','three']},
    error => error ? rendered.reject(new Error(error)) : rendered.resolve())
  try {
    preview.offer([{number:1, turns:[1,2,3].map(slot => ({slot, response:{turn:'**Packed worker turn**'}}))}])
    await rendered.promise
    assert.match(readFileSync(preview.path, 'utf8'), /<strong>Packed worker turn<\\/strong>/u)
  } finally { await preview.close() }

  const formatter = hooks.tool?.format_debate_response
  const persistence = hooks.tool?.persist_debate_transcript
  assert.ok(formatter, "the installed plugin must register format_debate_response")
  assert.ok(persistence, "the installed plugin must register persist_debate_transcript")

  const formatted = await formatter.execute(
    { response: JSON.stringify({ turn: "Packed installer response" }), schema: "round1" },
    { directory: project },
  )
  assert.deepEqual(JSON.parse(formatted), { turn: "Packed installer response" })

  const markdown = \`# Debate: Packed installer smoke

**Date:** <timestamp>
**Topic:** Verify the installed plugin
**Maximum rounds:** 1
**Rounds completed:** 1
**Participants:** Participant 1 (debate-one), Participant 2 (debate-two), Participant 3 (debate-three)
**Consensus reached:** No

---

## Round 1

### Participant 1 (debate-one)

**safe markdown** <img src=x onerror=alert(1)>

### Participant 2 (debate-two)

Second turn.

### Participant 3 (debate-three)

Third turn.

---

## Final Synthesis

Final synthesis.
\`
  const result = await persistence.execute(
    { markdown, slug: "packed-installer-smoke" },
    { directory: project },
  )
  assert.equal(typeof result, "string")
  const paths = /^Markdown: (.+)\\nHTML: (.+)$/u.exec(result)
  assert.ok(paths, \`persistence tool returned unexpected paths: \${result}\`)
  const markdownPath = join(project, paths[1])
  const htmlPath = join(project, paths[2])
  assert.equal(relative(project, markdownPath).startsWith(\`..\${sep}\`), false)
  assert.equal(relative(project, htmlPath).startsWith(\`..\${sep}\`), false)

  const savedMarkdown = readFileSync(markdownPath, "utf8")
  assert.match(savedMarkdown, /^\\*\\*Date:\\*\\* [0-9]{4}-[0-9]{2}-[0-9]{2}$/mu)
  assert.match(savedMarkdown, /\\*\\*safe markdown\\*\\* <img src=x onerror=alert\\(1\\)>/u)
  const html = readFileSync(htmlPath, "utf8")
  assert.match(html, /<strong>safe markdown<\\/strong>/u)
  assert.ok(html.includes("&lt;img /&gt;"))
  assert.doesNotMatch(html, /onerror=/iu)
  assert.doesNotMatch(html, /<img\\b[^>]*onerror=/iu)
  assert.doesNotMatch(html, /<script\\b/iu)
  assert.doesNotMatch(html, /href=[\"']javascript:/iu)
} finally {
  await hooks.dispose?.()
}
`
}

function smokeInstalledCli(projectDirectory, packageDirectory) {
  const cli = join(packageDirectory, "dist", "cli", "scripts", "generate_html.js")
  assert.equal(existsSync(cli), true, "the tarball must ship a directly runnable JavaScript CLI")

  const debates = join(projectDirectory, "docs", "debates")
  mkdirSync(debates, { recursive: true })
  const explicitMarkdown = join(debates, "2026-08-13-packed-explicit.md")
  const latestMarkdown = join(debates, "2026-08-14-packed-latest.md")
  const transcript = (date) => `# Debate: Installed CLI smoke

**Date:** ${date}
**Topic:** Verify the packaged CLI
**Maximum rounds:** 1
**Rounds completed:** 1
**Participants:** Participant 1 (debate-one), Participant 2 (debate-two), Participant 3 (debate-three)
**Consensus reached:** No

---

## Round 1

### Participant 1 (debate-one)

**safe markdown** <img src=x onerror=alert(1)>

### Participant 2 (debate-two)

Second turn.

### Participant 3 (debate-three)

Third turn.

---

## Final Synthesis

Final synthesis.
`

  writeFileSync(explicitMarkdown, transcript("2026-08-13"))
  writeFileSync(latestMarkdown, transcript("2026-08-14"))

  const explicit = spawnSync(process.execPath, [cli, "docs/debates/2026-08-13-packed-explicit.md"], {
    cwd: projectDirectory,
    encoding: "utf8",
  })
  assert.equal(explicit.status, 0, `${explicit.stdout}\n${explicit.stderr}`)
  assert.equal(explicit.stdout.trim(), explicitMarkdown.replace(/\.md$/u, ".html"))

  const latest = spawnSync(process.execPath, [cli, "--latest"], {
    cwd: projectDirectory,
    encoding: "utf8",
  })
  assert.equal(latest.status, 0, `${latest.stdout}\n${latest.stderr}`)
  assert.equal(latest.stdout.trim(), latestMarkdown.replace(/\.md$/u, ".html"))

  for (const path of [explicit.stdout.trim(), latest.stdout.trim()]) {
    const html = readFileSync(path, "utf8")
    assert.match(html, /<strong>safe markdown<\/strong>/u)
    assert.ok(html.includes("&lt;img /&gt;"))
    assert.doesNotMatch(html, /onerror=/iu)
  }
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const workspace = mkdtempSync(join(tmpdir(), "opencode-debate-pack-smoke-"))
  try {
    const packDirectory = join(workspace, "pack")
    const projectDirectory = join(workspace, "project")
    const cacheDirectory = join(workspace, "npm-cache")
    mkdirSync(packDirectory)
    mkdirSync(projectDirectory)
    writeFileSync(join(projectDirectory, "package.json"), JSON.stringify({
      name: "opencode-debate-packed-install-smoke",
      version: "1.0.0",
      private: true,
      type: "module",
    }, null, 2) + "\n")

    const packOutput = run("npm", ["pack", "--json", "--pack-destination", packDirectory], { cwd: root })
    const packReport = JSON.parse(packOutput)
    const packageFiles = packageFilesFromReport(packReport)
    assertPackageFiles(packageFiles)
    assert.equal(existsSync(join(root, "dist", "cli")), false, "packing cleans generated CLI output")
    const entries = Array.isArray(packReport) ? packReport : Object.values(packReport)
    assert.equal(entries.length, 1)
    assert.equal(typeof entries[0].filename, "string")
    const tarball = join(packDirectory, entries[0].filename)

    run("npm", [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--no-save",
      "--package-lock=false",
      "--cache",
      cacheDirectory,
      tarball,
    ], { cwd: projectDirectory, timeout: 180_000 })

    const installedPackage = join(projectDirectory, "node_modules", "opencode-debate")
    assert.equal(lstatSync(installedPackage).isSymbolicLink(), false)
    assert.notEqual(realpathSync(installedPackage), root)

    // Exercise the installed JavaScript CLI as a consumer would, before any
    // TypeScript transformation used solely for the plugin-server smoke.
    smokeInstalledCli(projectDirectory, installedPackage)

    // Node intentionally disallows native TS stripping inside node_modules.
    // Transform the extracted tarball in place with TypeScript, rewrite relative
    // .ts imports to .js, and point the temporary install at its JS entrypoint.
    transformInstalledPackage(installedPackage)
    const installedPackageJson = join(installedPackage, "package.json")
    const packageJson = JSON.parse(readFileSync(installedPackageJson, "utf8"))
    assert.equal(packageJson.main, "./index.ts")
    packageJson.main = "./index.js"
    writeFileSync(installedPackageJson, JSON.stringify(packageJson, null, 2) + "\n")
    const entry = join(projectDirectory, "installed-runtime-smoke.mjs")
    writeFileSync(entry, installedRuntimeSmoke())
    const runtime = spawnSync(process.execPath, [entry], {
      cwd: projectDirectory,
      encoding: "utf8",
      env: {
        ...process.env,
        XDG_CONFIG_HOME: join(projectDirectory, "xdg-config"),
      },
      timeout: 60_000,
    })
    if (runtime.error !== undefined || runtime.status !== 0) {
      const detail = [runtime.stdout, runtime.stderr]
        .filter((value) => typeof value === "string" && value.trim() !== "")
        .join("\n")
      throw new Error(`installed TypeScript plugin smoke failed${detail ? `:\n${detail}` : ""}`)
    }
    process.stdout.write("packed installer smoke: ok\n")
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  try {
    main()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`packed installer smoke: ${message}\n`)
    process.exitCode = 1
  }
}
