#!/usr/bin/env node
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const DIST = join(ROOT, "dist")
const CLI = join(DIST, "cli")
const MARKER = join(DIST, ".opencode-debate-cli-build.json")
const GENERATED_FILES = [
  "scripts/generate_html.js",
  "scripts/render_markdown.mjs",
  "src/transcript-format.js",
].sort()

function errorCode(error) {
  return typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : undefined
}

function fail(message) {
  throw new Error(message)
}

function hashFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function directoryFiles(root, prefix = "") {
  const files = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relativePath = prefix === "" ? entry.name : join(prefix, entry.name)
    const absolutePath = join(root, relativePath)
    if (entry.isSymbolicLink()) fail(`CLI build must not contain symlinks: ${absolutePath}`)
    if (entry.isDirectory()) files.push(...directoryFiles(root, relativePath))
    else if (entry.isFile()) files.push(relativePath.replaceAll("\\", "/"))
    else fail(`CLI build contains an unsupported filesystem entry: ${absolutePath}`)
  }
  return files.sort()
}

function removeIfEmpty(path) {
  try {
    const stats = lstatSync(path)
    if (stats.isDirectory() && readdirSync(path).length === 0) rmdirSync(path)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}

function validateManifest(manifest) {
  assert.equal(manifest?.version, 1)
  assert.equal(typeof manifest.createdDistDirectory, "boolean")
  assert.deepEqual(Object.keys(manifest.files ?? {}).sort(), GENERATED_FILES)
  for (const digest of Object.values(manifest.files)) {
    assert.match(digest, /^[a-f0-9]{64}$/u)
  }
}

function removeGeneratedOutput(manifest) {
  validateManifest(manifest)
  if (!existsSync(CLI)) return

  const actualFiles = directoryFiles(CLI)
  assert.deepEqual(actualFiles, GENERATED_FILES)
  for (const relativePath of GENERATED_FILES) {
    const path = join(CLI, relativePath)
    const stats = lstatSync(path)
    assert.ok(stats.isFile(), `refusing to remove non-file CLI output: ${path}`)
    assert.equal(hashFile(path), manifest.files[relativePath], `refusing to remove changed CLI output: ${path}`)
  }

  for (const relativePath of GENERATED_FILES) unlinkSync(join(CLI, relativePath))
  removeIfEmpty(join(CLI, "scripts"))
  removeIfEmpty(join(CLI, "src"))
  removeIfEmpty(CLI)
}

function clean() {
  if (!existsSync(MARKER)) return
  const markerStats = lstatSync(MARKER)
  assert.ok(markerStats.isFile(), `refusing to remove non-file build marker: ${MARKER}`)
  const manifest = JSON.parse(readFileSync(MARKER, "utf8"))
  validateManifest(manifest)
  removeGeneratedOutput(manifest)
  unlinkSync(MARKER)
  if (manifest.createdDistDirectory) removeIfEmpty(DIST)
}

function build() {
  const distAlreadyExists = existsSync(DIST)
  if (distAlreadyExists) {
    const distStats = lstatSync(DIST)
    if (!distStats.isDirectory()) fail(`refusing to build CLI beneath non-directory: ${DIST}`)
  }
  if (existsSync(CLI)) fail(`refusing to overwrite existing CLI build output: ${CLI}`)
  if (existsSync(MARKER)) fail(`refusing to overwrite existing CLI build marker: ${MARKER}`)

  if (!distAlreadyExists) mkdirSync(DIST)
  let temporaryDirectory
  let published = false
  let manifest
  try {
    temporaryDirectory = mkdtempSync(join(DIST, `.opencode-debate-cli-${process.pid}-`))
    const compiler = join(ROOT, "node_modules", "typescript", "bin", "tsc")
    if (!existsSync(compiler)) fail("TypeScript is required to build the packaged CLI; run npm ci first")
    execFileSync(process.execPath, [
      compiler,
      "--target", "ESNext",
      "--module", "ESNext",
      "--moduleResolution", "Bundler",
      "--lib", "ESNext",
      "--types", "node",
      "--strict",
      "--skipLibCheck",
      "--allowImportingTsExtensions",
      "--rewriteRelativeImportExtensions",
      "--rootDir", ROOT,
      "--outDir", temporaryDirectory,
      join(ROOT, "scripts", "generate_html.ts"),
      join(ROOT, "src", "transcript-format.ts"),
      join(ROOT, "scripts", "render_markdown.d.ts"),
    ], { cwd: ROOT, stdio: "inherit" })

    copyFileSync(
      join(ROOT, "scripts", "render_markdown.mjs"),
      join(temporaryDirectory, "scripts", "render_markdown.mjs"),
    )
    const actualFiles = directoryFiles(temporaryDirectory)
    assert.deepEqual(actualFiles, GENERATED_FILES)
    manifest = {
      version: 1,
      createdDistDirectory: !distAlreadyExists,
      files: Object.fromEntries(GENERATED_FILES.map((file) => [
        file,
        hashFile(join(temporaryDirectory, file)),
      ])),
    }

    if (existsSync(CLI)) fail(`CLI build destination appeared during build: ${CLI}`)
    renameSync(temporaryDirectory, CLI)
    temporaryDirectory = undefined
    published = true
    writeFileSync(MARKER, `${JSON.stringify(manifest)}\n`, { flag: "wx" })
  } catch (error) {
    if (temporaryDirectory !== undefined) {
      // This directory was created by mkdtempSync for this build invocation.
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
    if (published && manifest !== undefined) {
      try {
        removeGeneratedOutput(manifest)
      } catch {
        // Preserve the build failure and leave any output that no longer matches ours.
      }
    }
    if (!distAlreadyExists) removeIfEmpty(DIST)
    throw error
  }
}

function main() {
  const action = process.argv[2]
  if (action === "build") build()
  else if (action === "clean") clean()
  else fail("Use 'build' or 'clean'.")
}

const isMain = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`build_cli: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
