import { DurableObject } from "cloudflare:workers"

import type {
  AgentModel,
  AgentPolicy,
  Change,
  Chat,
  ProviderAction,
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

  modelForChat(id: number) {
    return this.allowed(id) ? this.#providers.snapshot() : null
  }

  permitted(id: number, job: Snapshot) {
    return this.allowed(id) && this.#providers.matches(job)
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

  change({ id, action }: Change) {
    const sql = this.ctx.storage.sql
    if (action === "approve") sql.exec("INSERT OR IGNORE INTO chats (id) VALUES (?)", id)
    else if (action === "revoke") sql.exec("DELETE FROM chats WHERE id = ?", id)
    else sql.exec("UPDATE chats SET paused = ? WHERE id = ?", Number(action === "pause"), id)
    return this.list()
  }
}
