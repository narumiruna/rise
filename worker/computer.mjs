import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { copyFile, mkdir, mkdtempDisposable, readFile, writeFile } from "node:fs/promises"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { json } from "node:stream/consumers"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"
import { locks } from "node:worker_threads"
import { build } from "esbuild"
import workerd from "workerd"
import { workerDefaults } from "./environment.ts"
import { connect, enroll, settings, ToolError, UnknownWrite } from "./worker.mjs"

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

async function readSettings(directory, legacyOrigin) {
  const env = await readFile(join(directory, "worker.env"), "utf8").then(parseEnv, (error) => {
    if (error.code === "ENOENT" && legacyOrigin) return { RISE_URL: legacyOrigin }
    throw error
  })
  if (!env.RISE_URL) throw new Error("Set RISE_URL in worker.env")
  const config = settings({ ...workerDefaults, ...env }, workerDefaults.RISE_TOOLS.split(","))
  if (legacyOrigin && settings({ RISE_URL: legacyOrigin }).origin !== config.origin)
    throw new Error("The command URL does not match RISE_URL in worker.env")
  return config
}

export async function computer(originOrDirectory, legacyDirectory) {
  const directory = legacyDirectory ?? originOrDirectory
  const config = await readSettings(directory, legacyDirectory ? originOrDirectory : undefined)
  const storage = resolve(directory, ".rise-computers")
  // Older nodes share one workerd metadata database. Keep their files in place.
  const sharedStorage = existsSync(join(storage, "rise-computers"))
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
    perChat: true,
    async execute({ tool, args, workspace }, signal) {
      if (
        !config.tools.includes(tool) ||
        typeof workspace !== "string" ||
        !/^[a-f0-9]{64}$/.test(workspace)
      )
        throw new ToolError("Invalid tool or workspace")
      const job = { workspace, tool, args }
      // A workerd process needs exclusive access to its storage, even across different DOs.
      const disk = sharedStorage ? storage : join(storage, workspace)
      await mkdir(disk, { recursive: true, mode: 0o700 })
      const result = await locks.request(disk, { signal }, () =>
        run(bundle.outputFiles[0].contents, disk, job, signal).catch(() => {
          if (tool !== "read") throw new UnknownWrite()
          throw new ToolError("Computer unavailable")
        }),
      )
      if (!result.ok) throw new ToolError(result.output)
      return result.output
    },
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length < 1 || args.length > 2)
    throw new Error("Usage: npm run worker:computer -- <private-directory>")
  const directory = args.at(-1)
  const config = await computer(...args)
  const credential = await enroll(
    config.origin,
    join(directory, ".rise-credential"),
    join(directory, "registration-token"),
  )
  await connect(config, credential)
}
