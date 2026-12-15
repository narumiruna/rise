import { execFileSync } from "node:child_process"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs, parseEnv } from "node:util"
import { deployedWorkerUrl, registerWebhook } from "./webhook.mjs"

const { values } = parseArgs({
  options: { "dry-run": { type: "boolean" }, webhook: { type: "boolean" } },
})
const withWebhook = values.webhook && !values["dry-run"]
const { CLOUDFLARE_API_TOKEN } = parseEnv(readFileSync(".env", "utf8"))
const { ADMIN_TOKEN, WEBHOOK_SECRET, BOT_TOKEN, ENCRYPTION_KEY } = parseEnv(
  readFileSync(".secrets.production", "utf8"),
)
if (ENCRYPTION_KEY !== undefined && !/^[a-f0-9]{64}$/i.test(ENCRYPTION_KEY)) {
  throw new Error("ENCRYPTION_KEY must be a 32-byte hex key.")
}
if (!BOT_TOKEN || !ADMIN_TOKEN || !WEBHOOK_SECRET) {
  throw new Error("Set BOT_TOKEN, ADMIN_TOKEN and WEBHOOK_SECRET in .secrets.production.")
}

// Allowlist Worker secrets. Keep them out of the command line.
using directory = mkdtempDisposableSync(join(tmpdir(), "rise-deploy-"))
const file = join(directory.path, "secrets.json")
writeFileSync(file, JSON.stringify({ ADMIN_TOKEN, WEBHOOK_SECRET, BOT_TOKEN, ENCRYPTION_KEY }), {
  mode: 0o600,
})
const output = join(directory.path, "wrangler.jsonl")
const args = ["deploy", "--strict", "--secrets-file", file]
if (values["dry-run"]) args.push("--dry-run")
execFileSync("wrangler", args, {
  stdio: "inherit",
  env: {
    ...process.env,
    ...(withWebhook && { WRANGLER_OUTPUT_FILE_PATH: output }),
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_API_TOKEN: CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN,
  },
})

if (withWebhook) {
  const origin = deployedWorkerUrl(readFileSync(output, "utf8"))
  await registerWebhook(origin, { BOT_TOKEN, WEBHOOK_SECRET })
}
