import { readFile } from "node:fs/promises"
import { parseEnv } from "node:util"

function isWorkerUrl(url) {
  return typeof url === "string" && /^https:\/\/rise\.[a-z0-9-]+\.workers\.dev\/?$/.test(url)
}

export function lastDeployment(output) {
  return output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .findLast((entry) => entry.type === "deploy")
}

export function deployedWorkerUrl(output) {
  const deployment = lastDeployment(output)
  const origin = deployment?.worker_name === "rise" && deployment.targets?.find(isWorkerUrl)
  if (!origin)
    throw new Error("Deployment did not report a workers.dev URL. Webhook not registered.")
  return origin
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

export async function registerWebhook(origin, { BOT_TOKEN, WEBHOOK_SECRET }) {
  if (!isWorkerUrl(origin)) throw new Error("Pass the HTTPS workers.dev URL from the deployment.")
  if (!BOT_TOKEN || !WEBHOOK_SECRET) throw new Error("BOT_TOKEN and WEBHOOK_SECRET are required.")

  const bot = await telegram(BOT_TOKEN, "getMe")
  if (typeof bot?.username !== "string" || !/^[a-zA-Z0-9_]{1,32}$/.test(bot.username))
    throw new Error("Telegram did not return a valid bot username.")
  const url = new URL(`/telegram/${bot.username}`, origin).href
  const current = await telegram(BOT_TOKEN, "getWebhookInfo")
  if (typeof current?.url !== "string") throw new Error("Could not check the current webhook.")
  if (current.url && current.url !== url) {
    throw new Error("This bot has a different webhook. See README.md for Worker renames.")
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
  // Do not pick up a BOT_TOKEN exported for an existing polling bot.
  const secrets = parseEnv(await readFile(".env.production", "utf8"))
  await registerWebhook(process.argv[2], secrets)
}
