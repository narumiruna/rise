import { json } from "./admin/json"
import { matches } from "./admin/sessions"
import { telegram, type Update } from "./telegram/bot"

export { ChatAccess } from "./admin/access"
export { ChatSession } from "./agent/session"
export { ToolBroker } from "./tools/broker"

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    if (path === "/api/worker/register" || path === "/api/worker/connect")
      return env.BROKER.getByName("tools").fetch(request)
    if (
      path === "/api/workers" ||
      /^\/api\/auth\/(?:status|token|logout|prompt|remove|options|verify)$/.test(path) ||
      path === "/api/chats" ||
      /^\/api\/agent(?:\/(?:codex|login|providers(?:\/(?:check|discover))?))?$/.test(path)
    )
      return env.ACCESS.getByName("admin").fetch(request)
    const username = /^\/telegram\/([a-zA-Z0-9_]{1,32})$/.exec(path)?.[1]
    if (!username) return new Response("Not found", { status: 404 })
    if (request.method !== "POST") return new Response(null, { status: 405 })
    if (!matches(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.WEBHOOK_SECRET)) {
      return new Response(null, { status: 403 })
    }
    const update = await request.json<Update>().catch(() => null)
    if (!update) return new Response(null, { status: 400 })
    const reply = await telegram(update, username, env)
    return reply ? json(reply) : new Response(null, { status: 200 })
  },
} satisfies ExportedHandler<Env>
