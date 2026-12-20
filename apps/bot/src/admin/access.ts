import { DurableObject } from "cloudflare:workers"

import {
  type AgentModel,
  type AgentPolicy,
  type Change,
  type Chat,
  type FileTool,
  fileTools,
  type ProviderAction,
  type ToolGrant,
  type WorkerAction,
  type WorkerSettings,
} from "@narumitw/rise-contracts"
import type { ModelEnv, Snapshot } from "../agent/models"
import { Providers } from "./providers"
import { admin } from "./routes"
import { AdminSessions } from "./sessions"
import { withAdmin } from "./sign-in"

export class ChatAccess extends DurableObject {
  #providers: Providers
  #sessions: AdminSessions

  constructor(ctx: DurableObjectState, env: ModelEnv) {
    super(ctx, env)
    this.#providers = new Providers(ctx.storage, env)
    this.#sessions = new AdminSessions(ctx.storage, env.ADMIN_TOKEN)
    void ctx.blockConcurrencyWhile(async () => {
      await this.#providers.auth.trackSecrets()
      await this.#sessions.initialize()
    })
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)",
    )
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS grants (chatId INTEGER NOT NULL, tool TEXT NOT NULL, pool TEXT NOT NULL, PRIMARY KEY(chatId, tool))",
    )
  }

  override fetch(request: Request) {
    return withAdmin(request, this.#sessions, (body) => admin(request, this, body))
  }

  override alarm() {
    return this.#providers.auth.alarm()
  }

  async codex(method: string) {
    if (method === "POST")
      await this.#providers.change({ action: "login", id: "openai-codex" }, false)
    if (method === "DELETE")
      await this.#providers.change({ action: "disconnect", id: "openai-codex" }, false)
    return this.#providers.auth.codexStatus()
  }

  login() {
    return this.#providers.auth.login()
  }

  settings() {
    return this.#providers.settings()
  }

  async update(input: AgentModel | AgentPolicy | ProviderAction, policy: boolean) {
    const status = await this.#providers.change(input, policy)
    return status === 200 ? this.settings() : status
  }

  async inspect(id: string, discovery: boolean, endpoint?: string) {
    if (discovery) return this.#providers.discover(id, endpoint)
    return { configured: await this.#providers.check(id) }
  }

  #revision(id: number) {
    return this.ctx.storage.kv.get<number>(`tools:${id}`) ?? 0
  }

  async #invalidate(id: number) {
    const revision = this.#revision(id) + 1
    this.ctx.storage.kv.put(`tools:${id}`, revision)
    await this.env.BROKER.getByName("tools").invalidate(id, revision)
  }

  workers(input?: WorkerAction) {
    // Keep grant checks and pool deletion serialized across broker RPCs.
    if (input?.action === "grant" || input?.action === "deletePool")
      return this.ctx.blockConcurrencyWhile(() => this.#workers(input))
    return this.#workers(input)
  }

  async #workers(input?: WorkerAction): Promise<WorkerSettings | number> {
    const broker = this.env.BROKER.getByName("tools")
    const { sql } = this.ctx.storage
    if (input?.action === "deletePool") {
      if (typeof input.pool !== "string") return 400
      if (sql.exec("SELECT 1 FROM grants WHERE pool = ? LIMIT 1", input.pool).toArray().length)
        return 409
    }
    if (input?.action === "grant") {
      const { chatId, tool, pool } = input
      if (
        !Number.isSafeInteger(chatId) ||
        !fileTools.includes(tool) ||
        (pool !== null && (typeof pool !== "string" || !(await broker.hasPool(pool)))) ||
        !this.allowed(chatId)
      )
        return 400
      const change =
        pool === null
          ? sql.exec("DELETE FROM grants WHERE chatId = ? AND tool = ?", chatId, tool)
          : sql.exec(
              "INSERT INTO grants VALUES (?,?,?) ON CONFLICT(chatId, tool) DO UPDATE SET pool = excluded.pool WHERE pool != excluded.pool",
              chatId,
              tool,
              pool,
            )
      if (change.rowsWritten) await this.#invalidate(chatId)
    }
    const info = await broker.settings(input?.action === "grant" ? undefined : input)
    if (typeof info === "number") return info
    return {
      ...info,
      grants: sql.exec<ToolGrant>("SELECT * FROM grants ORDER BY chatId, tool").toArray(),
    }
  }

  modelForChat(id: number): Snapshot | null {
    if (!this.allowed(id)) return null
    const model = this.#providers.snapshot()
    const toolRevision = this.#revision(id)
    if (!toolRevision) return model
    const grants = this.ctx.storage.sql
      .exec<ToolGrant>("SELECT * FROM grants WHERE chatId = ? ORDER BY tool", id)
      .toArray()
    return { ...model, grants, toolRevision }
  }

  permitted(id: number, job: Snapshot) {
    return (
      this.allowed(id) &&
      this.#providers.matches(job) &&
      this.#revision(id) === (job.toolRevision ?? 0)
    )
  }

  canRun(id: number, model: Snapshot, tool: FileTool, pool: string) {
    return (
      this.permitted(id, model) &&
      this.ctx.storage.sql
        .exec("SELECT 1 FROM grants WHERE chatId = ? AND tool = ? AND pool = ?", id, tool, pool)
        .toArray().length === 1
    )
  }

  async authorize(id: number, job: Snapshot) {
    if (!this.permitted(id, job)) return
    const auth = await this.#providers.auth.resolve(job.provider, job.endpoint)
    return this.permitted(id, job) ? auth : undefined
  }

  allowed(id: number) {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM chats WHERE id = ? AND paused = 0", id).toArray()
        .length > 0
    )
  }

  list(): Chat[] {
    return this.ctx.storage.sql
      .exec<{ id: number; paused: number }>("SELECT id, paused FROM chats ORDER BY id")
      .toArray()
      .map(({ id, paused }) => ({ id, paused: Boolean(paused) }))
  }

  async change({ id, action }: Change) {
    const sql = this.ctx.storage.sql
    if (action === "approve") sql.exec("INSERT OR IGNORE INTO chats (id) VALUES (?)", id)
    else if (action === "revoke") sql.exec("DELETE FROM chats WHERE id = ?", id)
    else sql.exec("UPDATE chats SET paused = ? WHERE id = ?", Number(action === "pause"), id)
    if (action === "revoke") sql.exec("DELETE FROM grants WHERE chatId = ?", id)
    if ((action === "pause" || action === "revoke") && this.#revision(id))
      await this.#invalidate(id)
    return this.list()
  }
}
