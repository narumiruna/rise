import type { Change } from "./contracts"
import { telegram, type Update } from "./telegram"

export { ChatAccess } from "./access"
export { ChatSession } from "./session"

type Bindings = Env & { ADMIN_TOKEN?: string; WEBHOOK_SECRET?: string }

function matches(actual: string | null, secret: string | undefined) {
  if (!secret || !actual) return false
  const encoder = new TextEncoder()
  const a = encoder.encode(actual)
  const b = encoder.encode(secret)
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b)
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
}

async function admin(request: Request, env: Bindings) {
  const auth = request.headers.get("Authorization")
  if (!auth?.startsWith("Bearer ") || !matches(auth.slice(7), env.ADMIN_TOKEN)) {
    return json({ error: "Unauthorized" }, 401)
  }
  const access = env.ACCESS.getByName("admin")
  if (request.method === "GET") return json(await access.list())
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405)
  const change = await request.json<Change>().catch(() => null)
  if (
    !change ||
    !Number.isSafeInteger(change.id) ||
    !change.id ||
    !["approve", "pause", "resume", "revoke"].includes(change.action)
  ) {
    return json({ error: "Invalid chat or action" }, 400)
  }
  return json(await access.change({ id: change.id, action: change.action }))
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname
    if (path === "/api/chats") return admin(request, env)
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
} satisfies ExportedHandler<Bindings>
