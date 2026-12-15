import type { AgentModel, Change } from "@narumitw/rise-contracts"
import { catalog } from "./agent/models"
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
  if (path === "/api/agent/codex") {
    if (request.method === "GET") return json(await access.codexStatus())
    if (request.method === "POST") return json(await access.connectCodex())
    if (request.method === "DELETE") return json(await access.disconnectCodex())
    return json({ error: "Method not allowed" }, 405)
  }
  if (path === "/api/agent") {
    const providers = catalog(env)
    if (request.method === "GET")
      return json({ current: await access.model(), providers, codex: await access.codexStatus() })
    if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405)
    const input = await request.json<AgentModel>().catch(() => null)
    const provider = providers.find((item) => item.id === input?.provider)
    if (!input || !provider?.models.some((model) => model.id === input.modelId)) {
      return json({ error: "Invalid provider or model" }, 400)
    }
    if (provider.missingSecret) return json({ error: "Provider not configured" }, 409)
    const current = { provider: provider.id, modelId: input.modelId }
    if (!(await access.setModel(current))) return json({ error: "Sign in to Codex first" }, 409)
    return json({ current, providers, codex: await access.codexStatus() })
  }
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
    if (path === "/api/chats" || path === "/api/agent" || path === "/api/agent/codex")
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
