import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import test from "node:test"
import * as packageChecker from "../scripts/check_package.mjs"

test("package checker reads npm 12 object reports", () => {
  assert.equal(typeof packageChecker.packageFilesFromReport, "function")
  assert.deepEqual(packageChecker.packageFilesFromReport({
    "opencode-debate": {
      files: [{ path: "README.md" }, { path: "package.json" }],
    },
  }), ["README.md", "package.json"])
})

test("package checker accepts only the release allowlist", () => {
  const script = fileURLToPath(new URL("../scripts/check_package.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" })
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /package contents: ok/)
  const distCli = fileURLToPath(new URL("../dist/cli", import.meta.url))
  assert.equal(existsSync(distCli), false, "dry-run packing cleans generated CLI output")
})

test("package metadata ships only the migrated plugin runtime and its actual dependencies", () => {
  const packagePath = fileURLToPath(new URL("../package.json", import.meta.url))
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8"))

  assert.deepEqual(packageJson.files, [
    "config.example.yaml",
    "dist/cli/",
    "index.ts",
    "scripts/render_markdown.mjs",
    "src/",
  ])
  assert.equal(packageJson.main, "./index.ts")
  assert.equal(packageJson.engines.node, ">=24.15.0")
  assert.equal(packageJson.scripts.prepack, "node scripts/build_cli.mjs build")
  assert.equal(packageJson.scripts.postpack, "node scripts/build_cli.mjs clean")
  assert.deepEqual(packageJson.dependencies, {
    marked: "18.0.7",
    "sanitize-html": "2.17.6",
    yaml: "2.9.0",
  })
  assert.equal(packageJson.files.includes("config.yaml"), false)
  assert.equal(packageJson.files.includes("scripts/generate_html.py"), false)
  assert.equal(packageJson.files.some((path) => path.endsWith(".py")), false)
})

test("packed installer smoke is part of verification", () => {
  const packagePath = fileURLToPath(new URL("../package.json", import.meta.url))
  const packageJson = JSON.parse(readFileSync(packagePath, "utf8"))
  const verifyPath = fileURLToPath(new URL("../scripts/verify.sh", import.meta.url))
  const verifyScript = readFileSync(verifyPath, "utf8")

  assert.equal(packageJson.scripts["smoke:install"], undefined)
  assert.match(verifyScript, /node scripts\/smoke_packed_install\.mjs \|\| fail "packed installer smoke failed"/)
})
