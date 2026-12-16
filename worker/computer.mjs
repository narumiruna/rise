import { spawn } from "node:child_process"
import { once } from "node:events"
import { copyFile, mkdir, mkdtempDisposable, writeFile } from "node:fs/promises"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { json } from "node:stream/consumers"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import workerd from "workerd"
import { connect, enroll, settings, ToolError, UnknownWrite } from "./worker.mjs"

const tools = ["bash", "read", "write", "edit"]

// A single-use process lets a cancelled job stop even a non-yielding shell.
// Only the DO storage survives. The bridge alone holds the Rise credential.
async function run(bundle, storage, job, signal) {
  signal.throwIfAborted()
  await using temp = await mkdtempDisposable(join(tmpdir(), "rise-do-"))
  const socketPath = join(temp.path, "job.sock")
  await copyFile(
    new URL("./computer/config.capnp", import.meta.url),
    join(temp.path, "config.capnp"),
  )
  await writeFile(join(temp.path, "dist.mjs"), bundle)
  const child = spawn(
    workerd.default,
    [
      "serve",
      "--experimental",
      "--control-fd=3",
      "-s",
      "local=unix:job.sock",
      "-d",
      `storage=${storage}`,
      "config.capnp",
    ],
    { cwd: temp.path, env: {}, stdio: ["ignore", "ignore", "ignore", "pipe"] },
  )
  const closed = once(child, "close")
  const abort = () => child.kill("SIGKILL")
  let complete = false
  signal.addEventListener("abort", abort, { once: true })
  try {
    signal.throwIfAborted()
    await Promise.race([once(child.stdio[3], "data"), closed])
    signal.throwIfAborted()
    const req = request({ socketPath, method: "POST", agent: false })
    req.end(JSON.stringify(job))
    const [response] = await once(req, "response")
    if (response.statusCode !== 200) throw new Error("Workspace execution failed")
    const result = await json(response)
    complete = true
    return result
  } finally {
    child.kill(complete ? "SIGTERM" : "SIGKILL")
    await closed
    signal.removeEventListener("abort", abort)
  }
}

export async function computer(origin, directory) {
  const config = settings({ RISE_URL: origin, RISE_NAME: "workerd" })
  const storage = resolve(directory, ".rise-computers")
  await mkdir(storage, { recursive: true, mode: 0o700 })
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./computer/workspace.mjs", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
  })
  return {
    ...config,
    tools,
    async execute({ tool, args, workspace }, signal) {
      if (
        !tools.includes(tool) ||
        typeof workspace !== "string" ||
        !/^[a-f0-9]{64}$/.test(workspace)
      )
        throw new ToolError("Invalid tool or workspace")
      const job = { workspace, tool, args }
      const result = await run(bundle.outputFiles[0].contents, storage, job, signal).catch(() => {
        if (tool !== "read") throw new UnknownWrite()
        throw new ToolError("Computer unavailable")
      })
      if (!result.ok) throw new ToolError(result.output)
      return result.output
    },
  }
}

if (import.meta.main) {
  const [, , origin, directory] = process.argv
  if (!origin || !directory)
    throw new Error("Usage: npm run worker:computer -- <RISE_URL> <private-directory>")
  const config = await computer(origin, directory)
  const credential = await enroll(
    config.origin,
    join(directory, ".rise-credential"),
    join(directory, "registration-token"),
  )
  await connect(config, credential)
}
