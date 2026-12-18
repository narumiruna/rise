import { DurableObject } from "cloudflare:workers"
import { deliver, type Target } from "../telegram/delivery"
import type { Snapshot } from "./models"
import { openAgent } from "./pi"

type State = { count: number; recent: number[] }
type Input = { updateId: number; target: Target; text: string; model: Snapshot }
type Job = { id: number; payload: string | null }

export class ChatSession extends DurableObject {
  #agent?: Awaited<ReturnType<typeof openAgent>>

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS telegram_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT)",
    )
  }

  async accept(input: Input, action: "message" | "stats" | "reset") {
    const { storage } = this.ctx
    const state = storage.kv.get<State>("session") ?? { count: 0, recent: [] }
    if (state.recent.includes(input.updateId)) return null

    // Synchronous writes and the alarm are committed before the webhook is acknowledged.
    if (action === "reset") {
      const job = this.#first()
      state.count = 0
      storage.sql.exec("DELETE FROM telegram_inbox")
      storage.sql.exec("INSERT INTO telegram_inbox (payload) VALUES (NULL)")
      if (job?.payload) {
        const pending: Input = JSON.parse(job.payload)
        if (pending.model.grants?.length) {
          storage.kv.put("pending-cancel", {
            chatId: pending.target.chatId,
            updateId: pending.updateId,
          })
          this.ctx.waitUntil(
            this.#cancelTools().catch(() => {
              // The durable reset marker retries cancellation from the alarm.
            }),
          )
          // The reset alarm clears history. Do not hold the webhook open for Pi to stop.
          if (this.#agent) this.ctx.waitUntil(this.#agent.abort())
        }
      }
    } else if (action === "message") {
      state.count++
      storage.sql.exec("INSERT INTO telegram_inbox (payload) VALUES (?)", JSON.stringify(input))
    }
    state.recent = [...state.recent.slice(-127), input.updateId]
    storage.kv.put("session", state)
    if (action !== "stats") await storage.setAlarm(Date.now())
    return state.count
  }

  async #cancelTools() {
    const { kv } = this.ctx.storage
    const key = "pending-cancel"
    const pending = kv.get<{ chatId: number; updateId: number }>(key)
    if (!pending) return
    await this.env.BROKER.getByName("tools").cancel(pending.chatId, pending.updateId)
    if (kv.get<{ updateId: number }>(key)?.updateId === pending.updateId) kv.delete(key)
  }

  #first() {
    return this.ctx.storage.sql
      .exec<Job>("SELECT id, payload FROM telegram_inbox ORDER BY id LIMIT 1")
      .toArray()[0]
  }

  // One alarm at a time per object. Never block a webhook on model or Telegram I/O.
  override async alarm(info?: AlarmInvocationInfo) {
    const job = this.#first()
    if (!job) return
    try {
      if (job.payload === null) {
        await this.#cancelTools()
        const agent = await this.#open()
        await agent.reset()
      } else {
        await this.#respond(job.id, JSON.parse(job.payload))
      }
    } catch {
      if (this.#first()?.id !== job.id) return
      if (job.payload === null || (info?.retryCount ?? 0) < 2) throw new Error("Chat job failed")
      console.error("Telegram reply failed after retries")
    }
    this.ctx.storage.sql.exec("DELETE FROM telegram_inbox WHERE id = ?", job.id)
    if (this.#first()) await this.ctx.storage.setAlarm(Date.now())
  }

  async #open() {
    this.#agent ??= await openAgent(this.ctx.storage, this.env)
    return this.#agent
  }

  async #respond(id: number, input: Input) {
    const { target, updateId, text } = input
    const token = this.env.BOT_TOKEN
    if (!token) throw new Error("Missing BOT_TOKEN")
    const access = this.env.ACCESS.getByName("admin")
    const current = () => this.#first()?.id === id
    const permitted = await access.permitted(target.chatId, input.model)
    if (!current()) return
    let answer: string | undefined
    if (permitted) {
      const agent = await this.#open()
      answer = await agent.answer(text, {
        chatId: target.chatId,
        updateId,
        model: input.model,
        current,
      })
    }
    const allowed =
      answer && input.model.grants?.length
        ? await access.permitted(target.chatId, input.model)
        : await access.allowed(target.chatId)
    if (!allowed || !current()) return
    await deliver(token, target, answer || "目前無法取得回覆，請稍後再試。")
  }
}
