import type {
  AgentModel,
  AgentPolicy,
  Change,
  ProviderAction,
  WorkerAction,
} from "@narumitw/rise-contracts"
import type { ChatAccess } from "./access"
import { json } from "./json"

export async function admin(request: Request, access: ChatAccess, body: unknown) {
  const path = new URL(request.url).pathname
  if (path === "/api/workers") {
    if (!["GET", "POST"].includes(request.method)) return json({ error: "Method not allowed" }, 405)
    if (request.method === "POST" && !body) return json({ error: "Invalid action" }, 400)
    const result = await access.workers(
      request.method === "GET" ? undefined : (body as WorkerAction),
    )
    return typeof result === "number"
      ? json({ error: "Invalid worker settings" }, result)
      : json(result)
  }
  if (path !== "/api/chats") {
    const method = request.method
    if (path === "/api/agent/codex" && ["GET", "POST", "DELETE"].includes(method))
      return json(await access.codex(method))
    if (path === "/api/agent/login" && method === "GET") return json(access.login())
    if (path === "/api/agent" && method === "GET") return json(await access.settings())
    if (
      (path === "/api/agent" && method === "PUT") ||
      (path === "/api/agent/providers" && method === "POST")
    ) {
      const input = body as AgentModel | AgentPolicy | ProviderAction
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
      const input = body as { id: string; endpoint?: string }
      if (typeof input?.id !== "string") return json({ error: "Invalid provider" }, 400)
      const result = await access.inspect(input.id, path.endsWith("/discover"), input.endpoint)
      return typeof result === "number"
        ? json({ error: "Discovery unavailable" }, result)
        : json(result)
    }
    return json({ error: "Method not allowed" }, 405)
  }
  if (request.method === "GET") return json(access.list())
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405)
  const change = body as Change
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
