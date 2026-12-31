import { DurableObject } from "cloudflare:workers"
import { deliver, type Target } from "../telegram/delivery"
import { GitJobs, gitCancelled } from "./git-jobs"
import type { Snapshot } from "./models"
import { destinationOf, openAgent } from "./pi"
import { Repositories } from "./repositories"

const uncertain = "無法確認操作結果。請先檢查外部服務，勿直接重試。"

type State = { count: number; recent: number[] }
type Input = { updateId: number; target: Target; text: string; model: Snapshot; git?: true }
type Job = { id: number; payload: string | null }

export class ChatSession extends DurableObject {
  #agent?: Awaited<ReturnType<typeof openAgent>>
  #repos: Repositories
  #git: GitJobs

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.#repos = new Repositories(ctx.storage)
    this.#git = new GitJobs(ctx.storage, this.#repos)
    const { sql, kv } = ctx.storage
    sql.exec(
      "CREATE TABLE IF NOT EXISTS telegram_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT)",
    )
    sql.exec("CREATE TABLE IF NOT EXISTS telegram_receipts (update_id INTEGER PRIMARY KEY)")
    // Also import on re-upgrade. A pending edit can be older than the
    // previous Worker's 128 recent IDs, and /reset can discard its payload.
    const state = kv.get<State>("session")
    if (state)
      sql.exec(
        "INSERT OR IGNORE INTO telegram_receipts SELECT value FROM json_each(?)",
        JSON.stringify(state.recent),
      )
    sql.exec(`INSERT OR IGNORE INTO telegram_receipts
      SELECT json_extract(payload, '$.updateId') FROM telegram_inbox
      WHERE json_valid(payload) AND json_type(payload, '$.updateId') = 'integer'`)
  }

  async accept(input: Input, action: "message" | "stats" | "reset") {
    const { storage } = this.ctx
    const state = storage.kv.get<State>("session") ?? { count: 0, recent: [] }
    if (state.recent.includes(input.updateId)) return null
    // Pi has no submission record for a queued edit discarded by /reset.
    if (action !== "stats") {
      const receipt = storage.sql.exec(
        "INSERT OR IGNORE INTO telegram_receipts (update_id) VALUES (?)",
        input.updateId,
      )
      if (!receipt.rowsWritten) return null
    }

    // Synchronous writes and the alarm are committed before the webhook is acknowledged.
    if (action === "reset") {
      this.#git.cancel()
      state.count = 0
      const first = this.#first()
      if (first) storage.kv.delete(`mcp-used:${first.id}`)
      storage.kv.delete("mcp-dispatched")
      storage.sql.exec("DELETE FROM telegram_inbox")
      storage.sql.exec("INSERT INTO telegram_inbox (payload) VALUES (NULL)")
    } else if (action === "message") {
      state.count++
      storage.sql.exec(
        "INSERT INTO telegram_inbox (payload) VALUES (?)",
        JSON.stringify({
          ...input,
          git:
            input.model.gitRevision !== undefined && input.model.grant !== undefined
              ? true
              : undefined,
        }),
      )
    }
    state.recent = [...state.recent.slice(-127), input.updateId]
    storage.kv.put("session", state)
    if (action !== "stats") await storage.setAlarm(Date.now() + 1)
    return state.count
  }

  #first() {
    return this.ctx.storage.sql
      .exec<Job>("SELECT id, payload FROM telegram_inbox ORDER BY id LIMIT 1")
      .toArray()[0]
  }

  // One alarm at a time per object. Never block a webhook on model or Telegram I/O.
  override async alarm(info?: AlarmInvocationInfo) {
    const job = this.#first()
    const orphan = this.#git.get()
    if (orphan && orphan.id !== job?.id) await this.#git.discard(orphan)
    if (!job) return
    try {
      if (job.payload === null) {
        const agent = await this.#open()
        await agent.reset()
      } else if ((await this.#respond(job.id, JSON.parse(job.payload))) === "queued") {
        await this.ctx.storage.setAlarm(Date.now() + 1)
        return
      }
    } catch {
      if (job.payload === null || (info?.retryCount ?? 0) < 2) throw new Error("Chat job failed")
      console.error("Telegram reply failed after retries")
    }
    const task = this.#git.get()
    if (task?.id === job.id) await this.#git.discard(task)
    this.ctx.storage.kv.delete(`mcp-used:${job.id}`)
    this.ctx.storage.kv.delete("mcp-dispatched")
    this.ctx.storage.sql.exec("DELETE FROM telegram_inbox WHERE id = ?", job.id)
    // A fast reset can finish in the alarm's own millisecond. Reusing
    // that timestamp can coalesce the next wake with the current one.
    if (this.#first()) await this.ctx.storage.setAlarm(Date.now() + 1)
  }

  async #open() {
    this.#agent ??= await openAgent(this.ctx, this.env, this.#repos)
    return this.#agent
  }

  async #respond(id: number, input: Input) {
    const { target, updateId, text } = input
    const token = this.env.BOT_TOKEN
    if (!token) throw new Error("Missing BOT_TOKEN")
    const access = this.env.ACCESS.getByName("admin")
    const current = () => this.#first()?.id === id
    // Only servers used by this turn can invalidate its answer. Keep the
    // dependency across alarm retries and reboots, without storing credentials.
    const used = new Set(this.ctx.storage.kv.get<string[]>(`mcp-used:${id}`))
    const permitted = async (server?: string) => {
      if (!current()) return false
      if (server && !used.has(server)) {
        used.add(server)
        this.ctx.storage.kv.put(`mcp-used:${id}`, [...used])
      }
      return (await access.permitted(target.chatId, input.model, [...used])) && current()
    }
    const dispatched = () => this.ctx.storage.kv.get<number>("mcp-dispatched") === updateId
    const mcpWarning = () => (dispatched() ? `\nMCP ${uncertain}` : "")
    let answer: string | undefined
    let stale = false
    const gitAllowed = async () => {
      if (stale || !current() || input.git !== true) return false
      const status = await access.jobStatus(target.chatId, input.model, [...used], true)
      // Only the switch can revoke Git without invalidating the rest of the turn.
      if (status === "git-disabled") return false
      if (status !== "ready") stale = true
      return !stale && current()
    }
    if (await permitted()) {
      const guard = async (server?: string) => {
        if (stale) return false
        if (!(await permitted(server))) stale = true
        return !stale
      }
      const ask = async (analysis?: string) => {
        const agent = await this.#open()
        const git = (await gitAllowed())
          ? this.#git.scope(id, text, current, gitAllowed, analysis)
          : undefined
        // A cancelled analysis must not become a normal, writable turn.
        if (analysis && !git) return
        return agent.answer(
          target.chatId,
          updateId,
          text,
          input.model,
          analysis ? gitAllowed : guard,
          () => !stale && current(),
          async (server, ...args) => {
            if (!current() || !used.has(server)) return
            return access.recoverMcp(target.chatId, input.model, [...used], server, ...args)
          },
          git,
        )
      }
      const task = this.#git.get()
      if (task?.id === id && task.phase !== "deciding") {
        answer = await this.#git.resume(
          task,
          destinationOf(input.model),
          current,
          gitAllowed,
          ask,
          mcpWarning(),
        )
        // A terminal Git reply can supersede an interrupted Pi submission.
        // Settle only this turn, even when retrying after the reply was saved.
        if (answer && current() && this.ctx.storage.kv.get("agent-submission") === updateId)
          await (await this.#open()).abandon(updateId)
      } else {
        answer =
          task?.phase === "deciding"
            ? await (await this.#open()).completedAnswer(updateId)
            : await ask()
        if (!stale && current() && this.#git.finishTurn(id, answer)) return "queued"
        // A model that saw Git before the switch changed can still emit a
        // queue decision even though the host denied the reservation.
        if (
          input.git &&
          (answer === "GIT_QUEUED" || answer === "GIT_ANALYZE") &&
          !(await gitAllowed())
        )
          answer = gitCancelled + mcpWarning()
      }
    }
    if (answer || used.size || this.#git.get()?.id === id) {
      const status = await access.jobStatus(target.chatId, input.model, [...used])
      if (!current() || status === "stale") return
      // Losing OAuth blocks the agent, not a fixed warning to an unchanged chat.
      // On a Telegram retry the persisted server IDs take this path without rerunning Pi.
      if (status === "reconnect") return deliver(token, target, `MCP 需要重新授權，${uncertain}`)
    } else if (!(await access.allowed(target.chatId, input.model.grant ?? 0)) || !current()) {
      return
    }
    if (stale) return
    if (answer?.trim()) return deliver(token, target, answer)
    return deliver(token, target, dispatched() ? uncertain : "目前無法取得回覆，請稍後再試。")
  }
}
