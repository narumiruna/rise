import { json } from "./admin/json"
import { mcpCallback } from "./admin/mcp-callback"
import { matches } from "./admin/sessions"
import { telegram, type Update } from "./telegram/bot"

export { ChatAccess } from "./admin/access"
export { ChatSession } from "./agent/session"

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    if (
      request.method === "GET" &&
      /^\/api\/agent\/mcp\/oauth\/callback\/[A-Za-z0-9_-]{43}$/.test(path)
    )
      return mcpCallback()
    if (
      /^\/api\/auth\/(?:status|token|logout|prompt|remove|options|verify)$/.test(path) ||
      path === "/api/chats" ||
      /^\/api\/agent(?:\/(?:codex|git|login|mcp(?:\/discover|\/oauth\/(?:start|finish|disconnect|cancel))?|providers(?:\/(?:check|discover))?))?$/.test(
        path,
      )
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
