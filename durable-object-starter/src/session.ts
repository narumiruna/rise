import { DurableObject } from "cloudflare:workers"

type Session = { count: number; recent: number[] }

export class ChatSession extends DurableObject {
  record(updateId: number, action: "message" | "stats" | "reset") {
    // One synchronous read-modify-write. No message text leaves the Worker for storage.
    const kv = this.ctx.storage.kv
    const state = kv.get<Session>("session") ?? { count: 0, recent: [] }
    if (state.recent.includes(updateId)) return null
    if (action === "reset") state.count = 0
    if (action === "message") state.count++
    state.recent = [...state.recent.slice(-127), updateId]
    kv.put("session", state)
    return state.count
  }
}
