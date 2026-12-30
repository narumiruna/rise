import { execFileSync } from "node:child_process"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs, parseEnv } from "node:util"
import { deployedWorkerUrl, registerWebhook } from "./webhook.mjs"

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

  // cf selects a Worker by mode in the app, not by --config at the monorepo root.
  function deployWorker(name, config, file, output) {
    const flags = values.cf ? ["--mode", name, "--worker", name] : ["--config", config, "--strict"]
    if (values["dry-run"]) flags.push("--dry-run")
    if (file) flags.push("--secrets-file", file)
    run(values.cf ? "cf" : "wrangler", ["deploy", ...flags], {
      stdio: "inherit",
      ...(values.cf && { cwd: "apps/bot" }),
      env: { ...deployEnv, ...(output && { WRANGLER_OUTPUT_FILE_PATH: output }) },
    })
  }

  deployWorker("rise-sandbox", "wrangler.sandbox.jsonc")

  using directory = mkdtempDisposableSync(join(tmpdir(), "rise-deploy-"))
  const file = join(directory.path, "secrets.json")
  writeFileSync(file, JSON.stringify(secrets), { mode: 0o600 })
  const output = join(directory.path, "wrangler.jsonl")
  deployWorker("rise", "wrangler.jsonc", file, withWebhook && output)

  if (withWebhook) {
    const origin = deployedWorkerUrl(readFileSync(output, "utf8"))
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
