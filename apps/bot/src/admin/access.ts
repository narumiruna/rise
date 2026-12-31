import { DurableObject } from "cloudflare:workers"

import type {
  AgentModel,
  AgentPolicy,
  Change,
  Chat,
  GitSettings,
  ProviderAction,
} from "@narumitw/rise-contracts"
import type { ModelEnv, Snapshot } from "../agent/models"
import type { McpRecover } from "../mcp-client"
import { McpServers } from "./mcp"
import { Providers } from "./providers"
import { admin } from "./routes"
import { AdminSessions } from "./sessions"
import { withAdmin } from "./sign-in"

function validGitSettings(value: unknown): value is GitSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const { enabled, revision } = value as GitSettings
  return (
    Object.keys(value).length === 2 &&
    typeof enabled === "boolean" &&
    Number.isSafeInteger(revision) &&
    revision >= 0
  )
}

export class ChatAccess extends DurableObject {
  #providers: Providers
  #mcp: McpServers
  #sessions: AdminSessions

  constructor(ctx: DurableObjectState, env: ModelEnv) {
    super(ctx, env)
    this.#providers = new Providers(ctx.storage, env)
    this.#mcp = new McpServers(ctx.storage, env)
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
    return withAdmin(request, this.#sessions, (body, session, allowed) => {
      const { origin, pathname } = new URL(request.url)
      if (pathname.startsWith("/api/agent/mcp"))
        return this.#mcp.handle(request, body, { session, origin, allowed })
      return admin(request, this, body)
    })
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

  gitSettings(): GitSettings | undefined {
    let value: unknown
    try {
      value = this.ctx.storage.kv.get("git-settings")
    } catch {
      // Fail closed for Git without withholding ordinary messages.
      return
    }
    if (value === undefined) return { enabled: true, revision: 0 }
    if (validGitSettings(value) && value.enabled === (value.revision % 2 === 0)) return value
  }

  updateGit(input: unknown) {
    if (!validGitSettings(input)) return 400
    return this.ctx.storage.transactionSync(() => {
      const current = this.gitSettings()
      if (!current) return 503
      if (input.revision !== current.revision) return 409
      if (input.enabled === current.enabled) return current
      if (current.revision === Number.MAX_SAFE_INTEGER) return 503
      const next = { enabled: input.enabled, revision: current.revision + 1 }
      this.ctx.storage.kv.put("git-settings", next)
      return next
    })
  }

  #grant(id: number) {
    return this.ctx.storage.kv.get<number>(`chat-grant:${id}`) ?? 0
  }

  modelForChat(id: number) {
    if (!this.allowed(id)) return null
    const mcp = this.#mcp.snapshot()
    const git = this.gitSettings()
    return {
      ...this.#providers.snapshot(),
      grant: this.#grant(id),
      ...(mcp.length && { mcp }),
      ...(git?.enabled && { gitRevision: git.revision }),
    }
  }

  jobStatus(id: number, job: Snapshot, servers: string[], requireGit = false) {
    if (!this.allowed(id, job.grant ?? 0) || !this.#providers.matches(job)) return "stale"
    const states = servers.map((server) => this.#mcp.status(job, server))
    // A changed or disabled server suppresses even a warning about another server.
    if (states.includes("stale")) return "stale"
    if (states.includes("reconnect")) return "reconnect"
    if (requireGit) {
      const git = this.gitSettings()
      // Only inbox entries carrying the original Git capability can use revision zero.
      const revision = job.gitRevision === undefined ? 0 : job.gitRevision
      if (job.grant === undefined || !git?.enabled || git.revision !== revision)
        return "git-disabled"
    }
    return "ready"
  }

  permitted(id: number, job: Snapshot, servers: string[] = [], requireGit = false) {
    return this.jobStatus(id, job, servers, requireGit) === "ready"
  }

  async authorizeMcp(id: number, job: Snapshot, server: string) {
    const allowed = () => this.permitted(id, job, [server])
    if (!allowed()) return
    const target = await this.#mcp.authorize(server, allowed).catch(() => undefined)
    return allowed() ? target : undefined
  }

  async recoverMcp(
    id: number,
    job: Snapshot,
    used: string[],
    server: string,
    ...args: Parameters<McpRecover>
  ) {
    // A previous response can already have put this grant in reconnect.
    // Only record a scope challenge in that state. Never issue a token.
    const consent = args[1] === 403
    const allowed = () => {
      const status = this.jobStatus(id, job, used)
      return used.includes(server) && (status === "ready" || (consent && status === "reconnect"))
    }
    if (!allowed()) return
    const token = await this.#mcp.recover(server, allowed, ...args).catch(() => undefined)
    return !consent && allowed() ? token : undefined
  }

  async authorize(id: number, job: Snapshot, requireGit = false) {
    if (!this.permitted(id, job, [], requireGit)) return
    const auth = await this.#providers.auth.resolve(job.provider, job.endpoint)
    return this.permitted(id, job, [], requireGit) ? auth : undefined
  }

  allowed(id: number, grant?: number) {
    if (grant !== undefined && grant !== this.#grant(id)) return false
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
    const wasAllowed = this.allowed(id)
    if (action === "approve") sql.exec("INSERT OR IGNORE INTO chats (id) VALUES (?)", id)
    else if (action === "revoke") sql.exec("DELETE FROM chats WHERE id = ?", id)
    else sql.exec("UPDATE chats SET paused = ? WHERE id = ?", Number(action === "pause"), id)
    // Legacy jobs have grant zero. Start a new grant on activation even
    // if the chat was paused or revoked before grants were recorded.
    if (!wasAllowed && this.allowed(id))
      this.ctx.storage.kv.put(`chat-grant:${id}`, this.#grant(id) + 1)
    return this.list()
  }
}
