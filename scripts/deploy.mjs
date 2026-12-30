import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { parseArgs, parseEnv } from "node:util"
import { readWorker } from "../apps/bot/cloudflare.config.ts"
import { deployedWorkerUrl, lastDeployment, registerWebhook } from "./webhook.mjs"

export async function deploy({ args, settings, env, run }) {
  const { values } = parseArgs({
    args,
    options: {
      cf: { type: "boolean" },
      "dry-run": { type: "boolean" },
      webhook: { type: "boolean" },
    },
  })
  if (values.cf && env.CLOUDFLARE_CI_OVERRIDE_WORKER_NAME) {
    throw new Error("Unset CLOUDFLARE_CI_OVERRIDE_WORKER_NAME before deploying two Workers.")
  }
  const withWebhook = values.webhook && !values["dry-run"]
  const { ADMIN_TOKEN, WEBHOOK_SECRET, BOT_TOKEN, ENCRYPTION_KEY } = settings
  if (ENCRYPTION_KEY !== undefined && !/^[a-f0-9]{64}$/i.test(ENCRYPTION_KEY)) {
    throw new Error("ENCRYPTION_KEY must be a 32-byte hex key.")
  }
  if (!BOT_TOKEN || !ADMIN_TOKEN || !WEBHOOK_SECRET) {
    throw new Error("Set BOT_TOKEN, ADMIN_TOKEN and WEBHOOK_SECRET in .env.production.")
  }

  // Pass application secrets only through Rise's secrets file, never through the shell.
  const secrets = { ADMIN_TOKEN, WEBHOOK_SECRET, BOT_TOKEN, ENCRYPTION_KEY }
  const deployEnv = { ...env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" }
  for (const name of Object.keys(secrets)) delete deployEnv[name]

  // cf copies the built assets after we write the secrets file.
  const temp = realpathSync.native(tmpdir())
  const assets = values.cf && readWorker("rise").assets?.directory
  if (assets && existsSync(assets)) {
    const root = realpathSync.native(assets)
    if (temp === root || temp.startsWith(root + sep)) {
      throw new Error("Set TMPDIR outside the public assets directory before deploying.")
    }
  }
  using directory = mkdtempDisposableSync(join(temp, "rise-deploy-"))
  // cf selects a Worker by mode in the app, not by --config at the monorepo root.
  function deployWorker(name, config, file) {
    const confirmVersion = values.cf && !values["dry-run"]
    const capture = confirmVersion || (withWebhook && name === "rise")
    const output = join(directory.path, `${name}.jsonl`)
    const flags = values.cf ? ["--mode", name, "--worker", name] : ["--config", config, "--strict"]
    if (values["dry-run"]) flags.push("--dry-run")
    if (file) flags.push("--secrets-file", file)
    run(values.cf ? "cf" : "wrangler", ["deploy", ...flags], {
      stdio: "inherit",
      ...(values.cf && { cwd: "apps/bot" }),
      env: { ...deployEnv, ...(capture && { WRANGLER_OUTPUT_FILE_PATH: output }) },
    })
    if (!capture) return
    const report = readFileSync(output, "utf8")
    // Declining cf's overwrite prompt can return exit code 0 with no new version.
    if (confirmVersion) {
      const record = lastDeployment(report)
      if (
        record?.worker_name !== name ||
        typeof record.version_id !== "string" ||
        !record.version_id.trim()
      ) {
        throw new Error(`cf did not confirm a new version of ${name}. Deployment stopped.`)
      }
    }
    return report
  }

  // cf checks the assets directory before Wrangler's custom build hook runs.
  if (values.cf) run("npm", ["run", "build:web"], { stdio: "inherit", env: deployEnv })
  deployWorker("rise-sandbox", "wrangler.sandbox.jsonc")

  const file = join(directory.path, "secrets.json")
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 })
  const report = deployWorker("rise", "wrangler.jsonc", file)

  if (withWebhook) {
    const origin = deployedWorkerUrl(report)
    await registerWebhook(origin, { BOT_TOKEN, WEBHOOK_SECRET })
  }
}

if (import.meta.main) {
  await deploy({
    args: process.argv.slice(2),
    settings: parseEnv(readFileSync(".env.production", "utf8")),
    env: process.env,
    run: execFileSync,
  })
}
