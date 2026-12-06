import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { join, resolve, sep } from "node:path"
import { renderTranscript, TranscriptError } from "./transcript-format.ts"

export type TranscriptPublicationOptions = {
  publicationBarrier?: string
  generationBarrier?: string
  postPublicationBarrier?: string
  lnExecutable?: string
}

export type TranscriptPublication = {
  markdownPath: string
  htmlPath?: string
  generationError?: string
}

type DirectoryIdentity = readonly [bigint, bigint]
type PublicationIdentity = {
  project: DirectoryIdentity
  docs: DirectoryIdentity
  debates: DirectoryIdentity
  filename: string
  source: DirectoryIdentity
}
type OpenDirectories = {
  project: number
  docs: number
  debates: number
}

const DIRECTORY_FLAGS = constants.O_RDONLY
  | (constants.O_DIRECTORY ?? 0)
  | (constants.O_NOFOLLOW ?? 0)
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const READ_ONLY = constants.O_RDONLY | NOFOLLOW
const LINUX_LN = "/usr/bin/ln"

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fail(message: string): never {
  throw new TranscriptError(message)
}

function procPath(descriptor: number, child = ""): string {
  return child === ""
    ? `/proc/self/fd/${descriptor}`
    : `/proc/self/fd/${descriptor}/${child}`
}

function assertLinuxDescriptorSupport(): void {
  if (process.platform !== "linux") {
    fail("Linux is required for descriptor-relative transcript publication")
  }
  if (constants.O_DIRECTORY === undefined || constants.O_NOFOLLOW === undefined) {
    fail("platform lacks the no-follow directory-open flags required for safe publication")
  }
  try {
    if (!statSync("/proc/self/fd").isDirectory()) {
      fail("Linux /proc/self/fd is required for safe descriptor publication")
    }
  } catch (error) {
    if (error instanceof TranscriptError) throw error
    fail("Linux /proc/self/fd is required for safe descriptor publication")
  }
}

function openExistingDirectory(path: string): number {
  const absolute = resolve(path)
  let current = openSync(sep, DIRECTORY_FLAGS)
  try {
    for (const component of absolute.split(sep).filter(Boolean)) {
      const next = openSync(procPath(current, component), DIRECTORY_FLAGS)
      closeSync(current)
      current = next
    }
    return current
  } catch (error) {
    closeSync(current)
    throw error
  }
}

function openOrCreateDirectory(parent: number, name: string): number {
  try {
    return openSync(procPath(parent, name), DIRECTORY_FLAGS)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
  try {
    mkdirSync(procPath(parent, name), 0o755)
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error
  }
  return openSync(procPath(parent, name), DIRECTORY_FLAGS)
}

function openTranscriptDirectories(projectDirectory: string, create: boolean): OpenDirectories {
  const project = openExistingDirectory(projectDirectory)
  let docs: number | undefined
  let debates: number | undefined
  try {
    if (create) {
      docs = openOrCreateDirectory(project, "docs")
      debates = openOrCreateDirectory(docs, "debates")
    } else {
      docs = openSync(procPath(project, "docs"), DIRECTORY_FLAGS)
      debates = openSync(procPath(docs, "debates"), DIRECTORY_FLAGS)
    }
    return { project, docs, debates }
  } catch (error) {
    if (debates !== undefined) closeSync(debates)
    if (docs !== undefined) closeSync(docs)
    closeSync(project)
    if (errorCode(error) === "ELOOP" || errorCode(error) === "ENOTDIR") {
      fail("Transcript directory path components must not be symlinks or non-directories")
    }
    throw error
  }
}

function directoryIdentity(descriptor: number): DirectoryIdentity {
  const value = fstatSync(descriptor, { bigint: true })
  if (!value.isDirectory()) fail("publication component is not a directory")
  return [value.dev, value.ino]
}

function sameIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left[0] === right[0] && left[1] === right[1]
}

function identities(directories: OpenDirectories): Pick<PublicationIdentity, "project" | "docs" | "debates"> {
  return {
    project: directoryIdentity(directories.project),
    docs: directoryIdentity(directories.docs),
    debates: directoryIdentity(directories.debates),
  }
}

function closeDirectories(directories: OpenDirectories): void {
  closeSync(directories.debates)
  closeSync(directories.docs)
  closeSync(directories.project)
}

function canonicalDirectoriesMatch(
  projectDirectory: string,
  expected: Pick<PublicationIdentity, "project" | "docs" | "debates">,
): boolean {
  let directories: OpenDirectories | undefined
  try {
    directories = openTranscriptDirectories(projectDirectory, false)
    const actual = identities(directories)
    return sameIdentity(actual.project, expected.project)
      && sameIdentity(actual.docs, expected.docs)
      && sameIdentity(actual.debates, expected.debates)
  } catch {
    return false
  } finally {
    if (directories !== undefined) closeDirectories(directories)
  }
}

function fsyncDirectory(descriptor: number): void {
  try {
    fsyncSync(descriptor)
  } catch (error) {
    if (!["EBADF", "EINVAL", "ENOTSUP"].includes(errorCode(error) ?? "")) throw error
  }
}

function writeAll(descriptor: number, payload: Buffer): void {
  let offset = 0
  while (offset < payload.length) {
    const written = writeSync(descriptor, payload, offset, payload.length - offset)
    if (written <= 0) throw new Error("short file write")
    offset += written
  }
}

function regularIdentity(descriptor: number): DirectoryIdentity {
  const value = fstatSync(descriptor, { bigint: true })
  if (!value.isFile()) fail("publication temporary is not a regular file")
  return [value.dev, value.ino]
}

function isSameRegularFile(path: string, identity: DirectoryIdentity): boolean {
  try {
    const value = lstatSync(path, { bigint: true })
    return value.isFile() && value.dev === identity[0] && value.ino === identity[1]
  } catch {
    return false
  }
}

function unlinkOwned(descriptor: number, name: string, identity: DirectoryIdentity): void {
  const path = procPath(descriptor, name)
  if (!isSameRegularFile(path, identity)) return
  unlinkSync(path)
  fsyncDirectory(descriptor)
}

function waitForPublicationRelease(path: string): void {
  try {
    const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      writeSync(descriptor, "ready\n")
    } finally {
      closeSync(descriptor)
    }
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error
  }
  const append = openSync(path, constants.O_WRONLY | constants.O_APPEND)
  try {
    writeSync(append, `pid:${process.pid}\n`)
  } finally {
    closeSync(append)
  }
  if ((readFileSync(path, "utf8").match(/pid:/gu)?.length ?? 0) >= 2) {
    const release = openSync(path, constants.O_WRONLY | constants.O_APPEND)
    try {
      writeSync(release, "release\n")
    } finally {
      closeSync(release)
    }
  }
  waitForRelease(path, "publication")
}

function waitForRelease(path: string, label: string): void {
  const deadline = Date.now() + 10_000
  while (true) {
    if (readFileSync(path, "utf8").includes("release\n")) return
    if (Date.now() >= deadline) throw new Error(`${label} barrier timed out`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}

function waitForGenerationRelease(path: string): void {
  writeFileSync(path, "ready\n", { encoding: "utf8" })
  waitForRelease(path, "generation")
}

function publishedStat(debatesDescriptor: number, filename: string) {
  return lstatSync(procPath(debatesDescriptor, filename), { bigint: true })
}

function sameRegularStats(
  stats: ReturnType<typeof publishedStat>,
  identity: DirectoryIdentity,
): boolean {
  return stats.isFile() && stats.dev === identity[0] && stats.ino === identity[1]
}

function conciseError(error: unknown): string {
  return errorMessage(error).replace(/^generate_html:\s*/u, "").replace(/\s+/gu, " ")
}

function publishMarkdown(
  projectDirectory: string,
  date: string,
  slug: string,
  markdown: string,
  options: TranscriptPublicationOptions,
): PublicationIdentity {
  assertLinuxDescriptorSupport()
  const directories = openTranscriptDirectories(projectDirectory, true)
  const expected = identities(directories)
  const temporaryName = `.${date}-${slug}-${process.pid}-${randomUUID()}.tmp`
  let temporaryDescriptor: number | undefined
  let sourceIdentity: DirectoryIdentity | undefined
  try {
    temporaryDescriptor = openSync(
      procPath(directories.debates, temporaryName),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
      0o600,
    )
    writeAll(temporaryDescriptor, Buffer.from(markdown, "utf8"))
    fsyncSync(temporaryDescriptor)
    sourceIdentity = regularIdentity(temporaryDescriptor)

    if (options.publicationBarrier !== undefined) {
      waitForPublicationRelease(options.publicationBarrier)
    }
    if (!canonicalDirectoriesMatch(projectDirectory, expected)) {
      fail("canonical transcript directory changed before publication")
    }
    if (!sameIdentity(regularIdentity(temporaryDescriptor), sourceIdentity)) {
      fail("temporary transcript inode changed before publication")
    }

    for (let suffix = 1; suffix < 2 ** 31; suffix++) {
      const filename = `${date}-${slug}${suffix === 1 ? "" : `-${suffix}`}.md`
      const link = spawnSync(
        options.lnExecutable ?? LINUX_LN,
        ["-L", "-T", "--", "/proc/self/fd/3", `/proc/self/fd/4/${filename}`],
        {
          encoding: "utf8",
          shell: false,
          stdio: ["ignore", "pipe", "pipe", temporaryDescriptor, directories.debates],
        },
      )
      if (link.error !== undefined) {
        if (errorCode(link.error) === "ENOENT") {
          throw new Error(`GNU coreutils ln could not be started: ${options.lnExecutable ?? LINUX_LN} was not found`)
        }
        throw link.error
      }
      if (link.status !== 0) {
        try {
          lstatSync(procPath(directories.debates, filename))
          continue
        } catch (error) {
          if (errorCode(error) === "ENOENT") {
            throw new Error(link.stderr.trim() || `GNU ln exited with status ${link.status ?? "unknown"}`)
          }
          throw error
        }
      }

      const created = publishedStat(directories.debates, filename)
      if (!sameRegularStats(created, sourceIdentity)) {
        unlinkOwned(directories.debates, filename, sourceIdentity)
        fail("published transcript inode did not match the written inode")
      }
      if (!canonicalDirectoriesMatch(projectDirectory, expected)) {
        unlinkOwned(directories.debates, filename, sourceIdentity)
        fail("canonical transcript directory changed during publication")
      }
      fsyncDirectory(directories.debates)
      return { ...expected, filename, source: sourceIdentity }
    }
    return fail("transcript filename suffix space exhausted")
  } finally {
    if (temporaryDescriptor !== undefined) {
      if (sourceIdentity !== undefined) unlinkOwned(directories.debates, temporaryName, sourceIdentity)
      closeSync(temporaryDescriptor)
    }
    closeDirectories(directories)
  }
}

function openCanonicalGenerationDirectories(
  projectDirectory: string,
  expected: PublicationIdentity,
): OpenDirectories {
  const directories = openTranscriptDirectories(projectDirectory, false)
  const actual = identities(directories)
  if (!sameIdentity(actual.project, expected.project)
    || !sameIdentity(actual.docs, expected.docs)
    || !sameIdentity(actual.debates, expected.debates)) {
    closeDirectories(directories)
    fail("canonical transcript directory changed before HTML generation")
  }
  return directories
}

function generateHtml(
  projectDirectory: string,
  publication: PublicationIdentity,
  options: TranscriptPublicationOptions,
): string {
  if (options.generationBarrier !== undefined) waitForGenerationRelease(options.generationBarrier)
  const directories = openCanonicalGenerationDirectories(projectDirectory, publication)
  const sourcePath = procPath(directories.debates, publication.filename)
  const outputName = publication.filename.replace(/\.md$/u, ".html")
  const outputPath = procPath(directories.debates, outputName)
  const temporaryName = `.${outputName.slice(0, -".html".length)}-${process.pid}-${randomUUID()}.tmp`
  let sourceDescriptor: number | undefined
  let temporaryDescriptor: number | undefined
  let temporaryIdentity: DirectoryIdentity | undefined
  let htmlIdentity: DirectoryIdentity | undefined
  let published = false
  try {
    sourceDescriptor = openSync(sourcePath, READ_ONLY)
    const sourceIdentity = regularIdentity(sourceDescriptor)
    if (!sameIdentity(sourceIdentity, publication.source)) {
      fail("published transcript identity changed before HTML generation")
    }
    let markdown: string
    try {
      markdown = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(sourceDescriptor))
    } catch (error) {
      if (error instanceof TypeError) fail(`Transcript is not valid UTF-8: ${error.message}`)
      throw error
    }
    if (!canonicalDirectoriesMatch(projectDirectory, publication)) {
      fail("canonical transcript directory changed during HTML generation")
    }
    const html = renderTranscript(markdown)
    temporaryDescriptor = openSync(
      procPath(directories.debates, temporaryName),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW,
      0o600,
    )
    writeAll(temporaryDescriptor, Buffer.from(html, "utf8"))
    fsyncSync(temporaryDescriptor)
    temporaryIdentity = regularIdentity(temporaryDescriptor)
    closeSync(temporaryDescriptor)
    temporaryDescriptor = undefined

    if (!canonicalDirectoriesMatch(projectDirectory, publication)) {
      fail("canonical transcript directory changed before HTML publication")
    }
    if (!isSameRegularFile(procPath(directories.debates, temporaryName), temporaryIdentity)) {
      fail("temporary HTML inode changed before publication")
    }
    renameSync(procPath(directories.debates, temporaryName), outputPath)
    htmlIdentity = temporaryIdentity
    temporaryIdentity = undefined
    published = true
    const htmlStats = publishedStat(directories.debates, outputName)
    if (!sameRegularStats(htmlStats, htmlIdentity)) fail("published HTML is not the owned regular file")
    if (options.postPublicationBarrier !== undefined) {
      waitForGenerationRelease(options.postPublicationBarrier)
    }
    const publishedStats = publishedStat(directories.debates, outputName)
    const publishedIdentityMatches = sameRegularStats(publishedStats, htmlIdentity)
    const canonicalIdentityMatches = canonicalDirectoriesMatch(projectDirectory, publication)
    if (!publishedIdentityMatches || !canonicalIdentityMatches) {
      fail("published HTML or canonical transcript directory changed after HTML publication")
    }
    fsyncDirectory(directories.debates)
    return resolve(projectDirectory, "docs", "debates", outputName)
  } catch (error) {
    if (published && htmlIdentity !== undefined) {
      try {
        if (isSameRegularFile(outputPath, htmlIdentity)) {
          unlinkSync(outputPath)
          fsyncDirectory(directories.debates)
        }
      } catch {
        // Preserve the original generation error while failing closed on cleanup.
      }
    }
    throw error
  } finally {
    if (temporaryDescriptor !== undefined) closeSync(temporaryDescriptor)
    if (temporaryIdentity !== undefined) {
      try {
        unlinkOwned(directories.debates, temporaryName, temporaryIdentity)
      } catch {
        // Do not mask the generation outcome with best-effort temporary cleanup.
      }
    }
    if (sourceDescriptor !== undefined) closeSync(sourceDescriptor)
    closeDirectories(directories)
  }
}

export function publishTranscript(
  projectDirectory: string,
  date: string,
  slug: string,
  markdown: string,
  options: TranscriptPublicationOptions = {},
): TranscriptPublication {
  const project = resolve(projectDirectory)
  let publication: PublicationIdentity
  try {
    publication = publishMarkdown(project, date, slug, markdown, options)
  } catch (error) {
    throw new Error(`Unable to publish Markdown transcript: ${errorMessage(error)}`)
  }
  const markdownPath = join(project, "docs", "debates", publication.filename)
  try {
    return {
      markdownPath,
      htmlPath: generateHtml(project, publication, options),
    }
  } catch (error) {
    return { markdownPath, generationError: conciseError(error) }
  }
}
