import { readFile } from "node:fs/promises"
import { parseEnv } from "node:util"

// Do not pick up a BOT_TOKEN exported for an existing polling bot.
const { BOT_TOKEN } = parseEnv(await readFile(".env.telegram", "utf8"))
const { WEBHOOK_SECRET } = parseEnv(await readFile(".dev.vars.production", "utf8"))
const origin = process.argv[2]
if (!/^https:\/\/durable-object-starter\.[a-z0-9-]+\.workers\.dev\/?$/.test(origin)) {
  throw new Error("Pass the HTTPS workers.dev URL from wrangler deploy.")
}
if (!BOT_TOKEN || !WEBHOOK_SECRET) throw new Error("BOT_TOKEN and WEBHOOK_SECRET are required.")

async function telegram(method, data = {}) {
  const response = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    redirect: "error",
  }).catch(() => null)
  if (!response?.ok)
    throw new Error(`Telegram ${method} failed. Check the bot token and connection.`)
  const result = await response.json()
  if (!result.ok) throw new Error(`Telegram ${method} failed.`)
  return result.result
}

const bot = await telegram("getMe")
const url = new URL(`/telegram/${bot.username}`, origin).href
const current = await telegram("getWebhookInfo")
if (current.url && current.url !== url) {
  throw new Error("This bot already has a different webhook. Use a new bot from BotFather.")
}
await telegram("setWebhook", { url, secret_token: WEBHOOK_SECRET, allowed_updates: ["message"] })
if ((await telegram("getWebhookInfo")).url !== url) throw new Error("Webhook verification failed.")
console.log(`Connected @${bot.username}. Send /id in Telegram, then approve the chat in the WebUI.`)
