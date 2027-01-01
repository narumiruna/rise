import { readFile } from "node:fs/promises"
import { parseEnv } from "node:util"
import cfConfig from "../apps/bot/cloudflare.config.ts"

export const { deployedWorkerUrl, registerWebhook } = webhookFor(cfConfig({ mode: "rise" }).worker)

export function lastDeployment(output) {
  return output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .findLast((entry) => entry.type === "deploy")
}

export function webhookFor({ domains, workersDev }) {
  const domain = domains?.[0]
  const customOrigin = domain && `https://${domain}`

  function isWorkerUrl(url) {
    if (typeof url !== "string") return false
    if (customOrigin) return url === customOrigin || url === `${customOrigin}/`
    return workersDev !== false && /^https:\/\/rise\.[a-z0-9-]+\.workers\.dev\/?$/.test(url)
  }

  function deployedWorkerUrl(output) {
    const deployment = lastDeployment(output)
    if (deployment?.worker_name === "rise" && Array.isArray(deployment.targets)) {
      // cf and Wrangler report custom domains as labels, not HTTPS URLs.
      if (domain && deployment.targets.includes(`${domain} (custom domain)`)) return customOrigin
      const origin = deployment.targets.find(isWorkerUrl)
      if (origin) return origin
    }
    throw new Error("Deployment did not report the configured Rise URL. Webhook not registered.")
  }

  async function registerWebhook(origin = customOrigin, secrets) {
    if (!isWorkerUrl(origin)) throw new Error("Pass the configured HTTPS URL for Rise.")
    await setWebhook(origin, secrets)
  }

  return { deployedWorkerUrl, registerWebhook }
}

async function telegram(token, method, data = {}) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    redirect: "error",
  }).catch(() => null)
  if (!response?.ok)
    throw new Error(`Telegram ${method} failed. Check the bot token and connection.`)
  const result = await response.json().catch(() => null)
  if (result?.ok !== true) throw new Error(`Telegram ${method} failed.`)
  return result.result
}

async function setWebhook(origin, { BOT_TOKEN, WEBHOOK_SECRET }) {
  if (!BOT_TOKEN || !WEBHOOK_SECRET) throw new Error("BOT_TOKEN and WEBHOOK_SECRET are required.")

  const bot = await telegram(BOT_TOKEN, "getMe")
  if (typeof bot?.username !== "string" || !/^[a-zA-Z0-9_]{1,32}$/.test(bot.username))
    throw new Error("Telegram did not return a valid bot username.")
  const path = `/telegram/${bot.username}`
  const url = new URL(path, origin).href
  const current = await telegram(BOT_TOKEN, "getWebhookInfo")
  if (typeof current?.url !== "string") throw new Error("Could not check the current webhook.")
  const migrating =
    current.url === `https://rise.narumitw.workers.dev${path}` &&
    url === `https://rise.narumi.dev${path}`
  if (current.url && current.url !== url && !migrating) {
    throw new Error("This bot has a different webhook. See Webhook Registration in README.md.")
  }
  await telegram(BOT_TOKEN, "setWebhook", {
    url,
    secret_token: WEBHOOK_SECRET,
    allowed_updates: ["message"],
  })
  if ((await telegram(BOT_TOKEN, "getWebhookInfo")).url !== url) {
    throw new Error("Webhook verification failed.")
  }
  console.log(
    `Connected @${bot.username}. Send /id in Telegram, then approve the chat in the WebUI.`,
  )
}

if (import.meta.main) {
  if (process.argv.length > 3) throw new Error("Pass at most one HTTPS URL.")
  // Do not pick up a BOT_TOKEN exported for an existing polling bot.
  const secrets = parseEnv(await readFile(".env.production", "utf8"))
  await registerWebhook(process.argv[2], secrets)
}
