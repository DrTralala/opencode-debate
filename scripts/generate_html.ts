#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { renderTranscript, TranscriptError } from "../src/transcript-format.ts"

const LEGACY_TRANSCRIPT_RE = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T([0-9]{2}-[0-9]{2}-[0-9]{2})Z-(.+)\.md$/u
const DATE_ONLY_TRANSCRIPT_RE = /^([0-9]{4}-[0-9]{2}-[0-9]{2})-(.+)\.md$/u

type LatestKey = [date: number[], time: number[], legacy: number, stem: string, suffix: bigint]

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : undefined
}

function fail(message: string): never {
  throw new TranscriptError(message)
}

function checkSymlink(path: string, message: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) fail(message)
  } catch (error) {
    if (error instanceof TranscriptError) throw error
    if (errorCode(error) !== "ENOENT") throw error
  }
}

function ensureTrustedDebatesRoot(cwd: string): string {
  const absoluteCwd = resolve(cwd)
  let current = absoluteCwd.startsWith(sep) ? sep : ""
  for (const component of absoluteCwd.split(sep).filter(Boolean)) {
    current = join(current, component)
    checkSymlink(current, "Project directory path components must not be symlinks")
  }
  checkSymlink(absoluteCwd, "Project directory must not be a symlink")

  const docs = join(absoluteCwd, "docs")
  const root = join(docs, "debates")
  for (const component of [docs, root]) {
    try {
      if (lstatSync(component).isSymbolicLink()) {
        fail("Transcript directory path components must not be symlinks")
      }
    } catch (error) {
      if (error instanceof TranscriptError) throw error
      if (errorCode(error) !== "ENOENT") {
        fail(`Could not inspect transcript directory: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return resolve(root)
}

function dateOnlyKey(path: string, names: ReadonlySet<string>): LatestKey {
  const match = DATE_ONLY_TRANSCRIPT_RE.exec(basename(path))
  if (match === null) fail("Transcript filename is not a date-only transcript")
  const date = match[1].split("-").map(Number)
  const rest = match[2]
  let stem = rest
  let suffix = 1n
  const separator = rest.lastIndexOf("-")
  if (separator >= 0) {
    const prefix = rest.slice(0, separator)
    const candidate = rest.slice(separator + 1)
    if (/^[0-9]+$/u.test(candidate) && BigInt(candidate) >= 2n
      && names.has(`${match[1]}-${prefix}.md`)) {
      stem = prefix
      suffix = BigInt(candidate)
    }
  }
  return [date, [0, 0, 0], 0, stem, suffix]
}

function latestKey(path: string, names: ReadonlySet<string>): LatestKey {
  const legacy = LEGACY_TRANSCRIPT_RE.exec(basename(path))
  if (legacy !== null) {
    return [
      legacy[1].split("-").map(Number),
      legacy[2].split("-").map(Number),
      1,
      legacy[3],
      1n,
    ]
  }
  return dateOnlyKey(path, names)
}

function compareTuple(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1
}

function compareLatestKeys(left: LatestKey, right: LatestKey): number {
  const dateOrder = compareTuple(left[0], right[0])
  if (dateOrder !== 0) return dateOrder
  const timeOrder = compareTuple(left[1], right[1])
  if (timeOrder !== 0) return timeOrder
  if (left[2] !== right[2]) return left[2] < right[2] ? -1 : 1
  if (left[3] !== right[3]) return left[3] < right[3] ? -1 : 1
  return left[4] === right[4] ? 0 : left[4] < right[4] ? -1 : 1
}

function latestTranscript(root: string): string {
  let entries: string[]
  try {
    entries = readdirSync(root).map((name) => join(root, name))
  } catch (error) {
    if (errorCode(error) === "ENOENT") entries = []
    else throw error
  }
  const candidates: string[] = []
  for (const path of entries) {
    if (!path.endsWith(".md")) continue
    const stats = lstatSync(path)
    if (stats.isSymbolicLink()) fail("Transcript path must not be a symlink")
    if (stats.isFile() && (LEGACY_TRANSCRIPT_RE.test(basename(path)) || DATE_ONLY_TRANSCRIPT_RE.test(basename(path)))) {
      candidates.push(resolve(path))
    }
  }
  if (candidates.length === 0) fail("No Markdown transcripts found in docs/debates")
  const names = new Set(candidates.map((path) => basename(path)))
  return candidates.reduce((latest, candidate) => compareLatestKeys(
    latestKey(candidate, names), latestKey(latest, names),
  ) > 0 ? candidate : latest)
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path))
}

function resolveExistingPath(candidate: string): string {
  try {
    return realpathSync(candidate)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
    try {
      return join(realpathSync(dirname(candidate)), basename(candidate))
    } catch (parentError) {
      if (errorCode(parentError) !== "ENOENT") throw parentError
      return resolve(candidate)
    }
  }
}

export function resolveTranscriptPath(arguments_: readonly string[], cwd: string = process.cwd()): string {
  const root = ensureTrustedDebatesRoot(cwd)
  if (arguments_.length === 1 && arguments_[0] === "--latest") return latestTranscript(root)
  if (arguments_.length !== 1 || arguments_[0].startsWith("-")) {
    fail("Specify exactly one transcript path or --latest")
  }
  const supplied = arguments_[0]
  let candidate = isAbsolute(supplied) ? supplied : resolve(cwd, supplied)
  try {
    if (lstatSync(candidate).isSymbolicLink()) fail("Transcript path must not be a symlink")
  } catch (error) {
    if (error instanceof TranscriptError) throw error
    if (errorCode(error) !== "ENOENT") throw error
  }
  candidate = resolveExistingPath(candidate)
  if (!isWithin(root, candidate)) fail("Transcript path must resolve beneath docs/debates")
  if (extname(candidate) !== ".md") fail("Transcript path must end in .md")
  try {
    if (!lstatSync(candidate).isFile()) fail(`Transcript does not exist: ${candidate}`)
  } catch (error) {
    if (error instanceof TranscriptError) throw error
    if (errorCode(error) === "ENOENT") fail(`Transcript does not exist: ${candidate}`)
    throw error
  }
  return candidate
}

function atomicWrite(path: string, content: string): void {
  const temporaryPath = join(dirname(path), `.${basename(path, extname(path))}-${process.pid}-${randomUUID()}.tmp`)
  let descriptor: number | undefined
  let temporaryExists = false
  try {
    descriptor = openSync(temporaryPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
    temporaryExists = true
    writeFileSync(descriptor, content, { encoding: "utf8" })
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    renameSync(temporaryPath, path)
    temporaryExists = false
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
    if (temporaryExists) {
      try {
        unlinkSync(temporaryPath)
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error
      }
    }
  }
}

export function generateTranscriptHtml(transcriptPath: string): string {
  let markdown: string
  try {
    markdown = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(transcriptPath))
  } catch (error) {
    if (error instanceof TypeError) fail(`Transcript is not valid UTF-8: ${error.message}`)
    throw error
  }
  const outputPath = transcriptPath.replace(/\.md$/u, ".html")
  atomicWrite(outputPath, renderTranscript(markdown))
  return outputPath
}

export function main(arguments_: readonly string[] = process.argv.slice(2), cwd: string = process.cwd()): number {
  try {
    const source = resolveTranscriptPath(arguments_, cwd)
    const output = generateTranscriptHtml(source)
    process.stdout.write(`${output}\n`)
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`generate_html: ${message}\n`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
