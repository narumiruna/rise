import { execFileSync } from "node:child_process"
import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseArgs, parseEnv } from "node:util"

const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } })
const { BOT_TOKEN, CLOUDFLARE_API_TOKEN } = parseEnv(readFileSync(".env", "utf8"))
const { ADMIN_TOKEN, WEBHOOK_SECRET } = parseEnv(readFileSync(".dev.vars.production", "utf8"))
if (!BOT_TOKEN || !ADMIN_TOKEN || !WEBHOOK_SECRET) {
  throw new Error(
    "Set BOT_TOKEN in .env and ADMIN_TOKEN and WEBHOOK_SECRET in .dev.vars.production.",
  )
}

// Only these three values belong in the Worker. Keep them out of the command line.
using directory = mkdtempDisposableSync(join(tmpdir(), "rise-deploy-"))
const file = join(directory.path, "secrets.json")
writeFileSync(file, JSON.stringify({ ADMIN_TOKEN, WEBHOOK_SECRET, BOT_TOKEN }), { mode: 0o600 })
const args = ["deploy", "--strict", "--secrets-file", file]
if (values["dry-run"]) args.push("--dry-run")
execFileSync("wrangler", args, {
  stdio: "inherit",
  env: {
    ...process.env,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    CLOUDFLARE_API_TOKEN: CLOUDFLARE_API_TOKEN || process.env.CLOUDFLARE_API_TOKEN,
  },
})
