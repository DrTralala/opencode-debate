import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { accessSync, chmodSync, constants, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const sentinel = "OPENCODE_DEBATE_VERIFY_OUTPUT_SENTINEL_7f3a"

function commandPath(command) {
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory, command)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Continue searching the inherited command path.
    }
  }
  throw new Error(`required test command not found: ${command}`)
}

test("verification prints captured Node test output when the suite fails", (t) => {
  const shims = mkdtempSync(join(tmpdir(), "opencode-debate-verify-shim-"))
  t.after(() => rmSync(shims, { recursive: true, force: true }))

  const nodeShim = join(shims, "node")
  writeFileSync(
    nodeShim,
    `#!/bin/sh
for argument in "$@"; do
  if [ "$argument" = "--test" ]; then
    printf '%s\\n' "${sentinel}"
    exit 1
  fi
done
exec "$VERIFY_REAL_NODE" "$@"
`,
  )
  chmodSync(nodeShim, 0o755)

  for (const command of ["git", "grep"]) {
    symlinkSync(commandPath(command), join(shims, command))
  }

  const result = spawnSync("/bin/sh", ["scripts/verify.sh"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: shims,
      VERIFY_REAL_NODE: process.execPath,
    },
  })

  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stderr, new RegExp(sentinel))
  assert.match(result.stderr, /test suite failed/)
  assert.doesNotMatch(result.stderr, /python3 is required|unittest/i)
})
