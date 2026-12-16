import assert from "node:assert/strict"
import { mkdtempDisposable, rename, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { computer } from "./computer.mjs"
import { workerEnv } from "./environment.ts"
import { UnknownWrite } from "./worker.mjs"

test("workerd reads worker.env and enforces its tool list across concurrent chats", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "rise-env-"))
  const file = join(dir.path, "worker.env")
  const origin = "https://rise.test:8443"
  await assert.rejects(computer(dir.path), { code: "ENOENT" })
  const legacy = await computer(origin, dir.path)
  assert.equal(legacy.origin, origin)
  assert.deepEqual(legacy.tools, ["bash", "read", "write", "edit"])
  await writeFile(file, "RISE_NAME=missing-url")
  await assert.rejects(computer(dir.path), /RISE_URL/)
  await writeFile(file, `RISE_URL=${origin}\nRISE_TOOLS=read,grep`)
  await assert.rejects(computer(dir.path), /RISE_TOOLS/)
  await writeFile(file, `RISE_URL=${origin}\nRISE_CAPACITY=9`)
  await assert.rejects(computer(dir.path), /RISE_CAPACITY/)
  await writeFile(
    file,
    `RISE_URL=${origin}
RISE_NAME="Local node"
RISE_TOOLS=read, write,read
RISE_CAPACITY=2
`,
  )
  await assert.rejects(computer("https://other.test", dir.path), /does not match/)
  const config = await computer(dir.path)
  assert.equal(config.origin, origin)
  assert.equal(config.name, "Local node")
  assert.equal(config.capacity, 2)
  assert.deepEqual(config.tools, ["read", "write"])
  const run = (workspace, tool, args) =>
    config.execute({ workspace, tool, args }, AbortSignal.timeout(5000))
  const a = "a".repeat(64)
  const b = "b".repeat(64)
  const path = "note.txt"
  await assert.rejects(run(a, "bash", { command: "pwd" }), /Invalid tool/)
  await assert.rejects(run(a, "edit", {}), /Invalid tool/)
  await Promise.all([
    run(a, "write", { path, content: "a" }),
    run(b, "write", { path, content: "b" }),
  ])
  assert.equal(await run(a, "read", { path }), "a")
  assert.equal(await run(b, "read", { path }), "b")

  // Recreate the original single-database layout with chat A's existing files.
  const storage = join(dir.path, ".rise-computers")
  await rename(join(storage, a, "rise-computers"), join(storage, "rise-computers"))
  const upgraded = await computer(origin, dir.path)
  const read = () =>
    upgraded.execute({ workspace: a, tool: "read", args: { path } }, AbortSignal.timeout(5000))
  assert.deepEqual(await Promise.all([read(), read()]), ["a", "a"])
})

test("workerd persists separate virtual files across jobs and never mounts the bridge directory", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "rise-computer-"))
  await writeFile(join(dir.path, ".rise-credential"), "bridge-only")
  await writeFile(join(dir.path, "worker.env"), workerEnv("https://rise.test"))
  const config = await computer(dir.path)
  assert.equal(config.origin, "https://rise.test")
  assert.equal(config.name, "workerd")
  assert.deepEqual(config.tools, ["bash", "read", "write", "edit"])
  assert.equal(config.capacity, 1)
  const a = "a".repeat(64)
  const b = "b".repeat(64)
  const run = (workspace, tool, args) =>
    config.execute({ workspace, tool, args }, AbortSignal.timeout(5000))
  const path = "note.txt"
  await run(a, "write", { path, content: "first" })
  await assert.rejects(run(a, "write", { path, content: "second" }), /already exists/)
  await run(b, "write", { path, content: "second" })
  await run(a, "edit", { path, oldText: "first", newText: "edited" })
  assert.equal(await run(a, "bash", { command: "cat note.txt | tee copy.txt" }), "edited")
  assert.equal(await run(a, "read", { path: "copy.txt" }), "edited")
  assert.equal(await run(b, "read", { path }), "second")
  await assert.rejects(run(b, "read", { path: "copy.txt" }), /not found/)
  await assert.rejects(run(a, "edit", { path, oldText: "e", newText: "x" }), /one match/)
  await assert.rejects(run(a, "read", { path: "../.rise-credential" }), /Invalid workspace path/)
  await assert.rejects(
    run(a, "bash", { command: `cat '${dir.path}/.rise-credential'` }),
    /Exit code: 1/,
  )
  await assert.rejects(run(a, "bash", { command: "exit 7" }), /Exit code: 7/)
  await assert.rejects(
    config.execute(
      { workspace: a, tool: "bash", args: { command: "sleep 5; echo late > note.txt" } },
      AbortSignal.timeout(300),
    ),
    UnknownWrite,
  )
  await assert.rejects(run(a, "exec", {}), /Invalid tool/)
  await assert.rejects(run(undefined, "read", { path }), /Invalid tool/)
  assert.equal(await run(a, "read", { path }), "edited")
})
