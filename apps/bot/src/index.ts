import type { AgentModel, AgentPolicy, Change, ProviderAction } from "@narumitw/rise-contracts"
import { readJson } from "./admin/json"
import { telegram, type Update } from "./telegram/bot"

export { ChatAccess } from "./admin/access"
export { ChatSession } from "./agent/session"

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

async function admin(request: Request, env: Env, path: string) {
  const auth = request.headers.get("Authorization")
  if (!auth?.startsWith("Bearer ") || !matches(auth.slice(7), env.ADMIN_TOKEN)) {
    return json({ error: "Unauthorized" }, 401)
  }
  const access = env.ACCESS.getByName("admin")
  if (path !== "/api/chats") {
    const method = request.method
    if (path === "/api/agent/codex" && ["GET", "POST", "DELETE"].includes(method))
      return json(await access.codex(method))
    if (path === "/api/agent/login" && method === "GET") return json(await access.login())
    if (path === "/api/agent" && method === "GET") return json(await access.settings())
    if (
      (path === "/api/agent" && method === "PUT") ||
      (path === "/api/agent/providers" && method === "POST")
    ) {
      const input = await readJson<AgentModel | AgentPolicy | ProviderAction>(request).catch(
        () => null,
      )
      if (!input) return json({ error: "Invalid settings" }, 400)
      const result = await access.update(input, path === "/api/agent")
      return typeof result === "number"
        ? json(
            { error: result === 409 ? "Provider not ready or in use" : "Invalid settings" },
            result,
          )
        : json(result)
    }
    if (
      method === "POST" &&
      (path === "/api/agent/providers/check" || path === "/api/agent/providers/discover")
    ) {
      const input = await readJson<{ id: string; endpoint?: string }>(request).catch(() => null)
      if (typeof input?.id !== "string") return json({ error: "Invalid provider" }, 400)
      const result = await access.inspect(input.id, path.endsWith("/discover"), input.endpoint)
      return typeof result === "number"
        ? json({ error: "Discovery unavailable" }, result)
        : json(result)
    }
    return json({ error: "Method not allowed" }, 405)
  }
  if (request.method === "GET") return json(await access.list())
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405)
  const change = await readJson<Change>(request).catch(() => null)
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
    if (
      path === "/api/chats" ||
      /^\/api\/agent(?:\/(?:codex|login|providers(?:\/(?:check|discover))?))?$/.test(path)
    )
      return admin(request, env, path)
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
