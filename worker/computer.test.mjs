import assert from "node:assert/strict"
import { mkdtempDisposable, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { computer } from "./computer.mjs"
import { UnknownWrite } from "./worker.mjs"

test("workerd persists separate virtual files across jobs and never mounts the bridge directory", async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), "rise-computer-"))
  await writeFile(join(dir.path, ".rise-credential"), "bridge-only")
  const config = await computer("https://rise.test", dir.path)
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
