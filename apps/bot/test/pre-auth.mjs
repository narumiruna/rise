// A Bearer-only deployment for downgrade tests. It must never construct the
// current ChatAccess: that would detect rotation before the next upgrade.
import { DurableObject } from "cloudflare:workers"

export class ChatSession extends DurableObject {}

export class ChatAccess extends DurableObject {
  async fetch(request) {
    const { sql, kv } = this.ctx.storage
    const path = new URL(request.url).pathname
    let data
    if (path === "/api/chats") {
      sql.exec(
        "CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)",
      )
      if (request.method === "POST") {
        const { id, action } = await request.json()
        if (action === "approve") sql.exec("INSERT INTO chats (id) VALUES (?)", id)
      }
      data = sql
        .exec("SELECT id, paused FROM chats ORDER BY id")
        .toArray()
        .map(({ id, paused }) => ({ id, paused: Boolean(paused) }))
    } else if (path === "/api/agent") {
      if (request.method === "PUT") {
        const policy = await request.json()
        kv.put("agent-policy", policy)
        kv.put("agent-model", policy.current)
      }
      data = kv.get("agent-policy")
    } else return new Response(null, { status: 404 })
    return Response.json(data, { headers: { "Cache-Control": "no-store" } })
  }
}

export default {
  fetch(request, env) {
    if (request.headers.get("Authorization") !== `Bearer ${env.ADMIN_TOKEN}`)
      return new Response(null, { status: 401, headers: { "Cache-Control": "no-store" } })
    return env.ACCESS.getByName("admin").fetch(request)
  },
}
