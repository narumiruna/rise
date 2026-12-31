import type { McpConnection, McpDiscovery, McpServer, McpSettings } from "@narumitw/rise-contracts"
import { validEndpoint, validOrigin } from "@narumitw/rise-contracts/endpoints"
import { z } from "zod"
import type { ModelEnv, Snapshot } from "../agent/models"
import {
  discoverMcp,
  McpCatalogLimit,
  McpChallenge,
  type McpRecover,
  type McpTarget,
} from "../mcp-client"
import { json } from "./json"
import { type AdminRequest, type Grant, McpLogin } from "./mcp-login"
import { ConfirmOrigin, check, McpFailure } from "./mcp-oauth"
import { type Sealed, SecretBox } from "./secret-box"

const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
const revision = z.uuid()
const edit = z.strictObject({ id, revision })
const endpoint = z.string().max(512)
const target = z.strictObject({ id, revision: revision.optional(), endpoint })
const connection = target.extend({
  authMode: z.enum(["none", "bearer", "oauth"]),
  token: z
    .string()
    .max(8192)
    .regex(/^[a-zA-Z0-9._~+/-]+=*$/)
    .nullish(),
  draft: z.uuid().optional(),
})
const oauthOrigins = z.array(z.string().refine(validOrigin)).max(5).optional()
const discovery = connection.extend({ login: z.literal(true).optional(), oauthOrigins })
const ticket = z.strictObject({ draft: z.uuid() })
const start = target.extend({
  oauthOrigins,
  draft: z.uuid().optional(),
  authMode: z.literal("oauth"),
  fingerprint: z.string(),
  clientId: z.string().trim().min(1).max(1024).optional(),
  clientSecret: z.string().min(1).max(8192).optional(),
})
const action = z.discriminatedUnion("action", [
  connection.extend({ action: z.literal("save"), enabled: z.boolean() }),
  edit.extend({ action: z.literal("toggle"), enabled: z.boolean() }),
  edit.extend({ action: z.literal("remove") }),
])

type Stored = Omit<McpServer, "hasToken" | "reconnect"> & { secret?: Sealed; grant?: Grant }
const key = "mcp-servers"

function binding({ id, endpoint }: McpConnection) {
  return new TextEncoder().encode(JSON.stringify(["mcp", id, endpoint]))
}

export class McpServers {
  readonly #kv: SyncKvStorage
  readonly #box: SecretBox
  readonly #login: McpLogin
  readonly #tests = new WeakMap<Stored, symbol>()
  #servers: Stored[]

  constructor(storage: DurableObjectStorage, env: ModelEnv) {
    this.#kv = storage.kv
    this.#box = new SecretBox(env.ENCRYPTION_KEY)
    this.#login = new McpLogin(this.#kv, this.#box)
    const saved = this.#kv.get<Stored[]>(key) ?? []
    this.#servers = saved.map((server): Stored => {
      // Never promote a restricted unpublished configuration to global access.
      if (server.authMode && !("chatIds" in server || "tools" in server)) return server
      const { id, endpoint, secret } = server
      return {
        id,
        endpoint,
        secret,
        revision: crypto.randomUUID(),
        enabled: false,
        authMode: secret ? "bearer" : "none",
      }
    })
    if (this.#servers.some((s, i) => s !== saved[i])) this.#kv.put(key, this.#servers)
  }

  #find(id: string) {
    return this.#servers.find((s) => s.id === id)
  }

  #settings(): McpSettings {
    return {
      encryptionAvailable: this.#box.available,
      servers: this.#servers.map(({ secret, grant, ...server }) => ({
        ...server,
        hasToken: !!secret,
        reconnect: server.authMode === "oauth" && (!grant || this.#login.reconnect(grant)),
      })),
    }
  }

  #replace(id: string, next?: Stored) {
    const prior = this.#find(id)
    if (prior?.grant && prior.grant.slot !== next?.grant?.slot) this.#kv.delete(prior.grant.slot)
    this.#login.clear(id, next?.grant)
    if (next) {
      const saved = { ...next, revision: crypto.randomUUID() }
      if (prior) this.#servers[this.#servers.indexOf(prior)] = saved
      else this.#servers.push(saved)
    } else this.#servers = this.#servers.filter((s) => s.id !== id)
    this.#kv.put(key, this.#servers)
    return this.#settings()
  }

  async handle(request: Request, body: unknown, admin: AdminRequest) {
    this.#login.prune()
    const route = new URL(request.url).pathname.slice("/api/agent/mcp".length)
    if (!route && request.method === "GET") return json(this.#settings())
    if (request.method !== "POST") return json({ error: "invalid" }, 405)
    try {
      if (route.startsWith("/oauth/")) {
        check(admin.session && admin.origin.startsWith("https://"), "expired", 403)
        return json(await this.#oauth(route, body, admin))
      }
      if (route === "/discover") {
        const resumed = ticket.safeParse(body).data
        if (resumed) {
          const { id, endpoint, revision } = this.#login.draft(admin, resumed.draft)
          body = { id, endpoint, revision, authMode: "oauth", draft: resumed.draft }
        }
        const { data } = discovery.safeParse(body)
        check(data, "invalid", 400)
        if (data.oauthOrigins?.length)
          check(admin.session && admin.origin.startsWith("https://"), "expired", 403)
        return json(await this.#discover(data, admin))
      }
      const { data } = action.safeParse(body)
      check(data, "invalid", 400)
      const previous = this.#find(data.id)
      check(previous?.revision === data.revision)
      if (data.action === "remove") return json(this.#replace(data.id))
      let input: McpConnection
      if (data.action === "toggle") {
        check(previous)
        if (!data.enabled) return json(this.#replace(data.id, { ...previous, enabled: false }))
        input = {
          id: data.id,
          revision: data.revision,
          endpoint: previous.endpoint,
          authMode: previous.authMode,
        }
      } else input = data
      const candidate = this.#candidate(input, admin)
      const { server, current } = candidate
      if (input.token) {
        server.secret = await this.#box.seal(input.token, binding(input))
      }
      const tools = await this.#test(server, current)
      check(current())
      check(previous || this.#servers.length < 8, "limit")
      // The authorization can expire while tools/list is in flight.
      if (server.grant) check(!this.#login.reconnect(server.grant), "authentication", 502)
      server.lastTest = { at: Date.now(), count: tools.length }
      server.enabled = data.enabled
      return json(this.#replace(data.id, server))
    } catch (error) {
      if (error instanceof McpFailure) return json({ error: error.code }, error.status)
      if (error instanceof McpCatalogLimit) return json({ error: "limit" }, 502)
      if (error instanceof McpChallenge) return json({ error: "authentication" }, 502)
      return json(
        { error: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "upstream" },
        502,
      )
    }
  }

  async #oauth(route: string, body: unknown, admin: AdminRequest) {
    if (route === "/oauth/finish")
      return this.#login.finish(
        body,
        admin,
        (s) => validEndpoint(s.endpoint, "mcp") && this.#find(s.id)?.revision === s.revision,
      )
    if (route === "/oauth/cancel") {
      const { data } = z.union([ticket, z.strictObject({ cancel: z.uuid() })]).safeParse(body)
      check(data, "invalid", 400)
      if ("cancel" in data) this.#login.cancel(admin, data.cancel)
      else this.#login.clear(this.#login.draft(admin, data.draft).id)
      return { ok: true }
    }
    if (route === "/oauth/disconnect") {
      const { data } = edit.safeParse(body)
      check(data, "invalid", 400)
      const server = this.#find(data.id)
      check(server && server.revision === data.revision && server.authMode === "oauth")
      return this.#replace(data.id, {
        ...server,
        enabled: false,
        grant: undefined,
        lastTest: undefined,
      })
    }
    const { data } = start.safeParse(body)
    check(data && (!data.clientSecret || data.clientId), "invalid", 400)
    const { server, current } = this.#candidate(data, admin)
    return this.#login.start(data, admin, current, server.grant)
  }

  #candidate(input: McpConnection, admin: AdminRequest) {
    const { id, endpoint, authMode, token, draft, revision } = input
    const previous = this.#find(id)
    check(previous?.revision === revision)
    check(previous || this.#servers.length < 8, "limit")
    check(validEndpoint(endpoint, "mcp"), "origin", 400)
    check((!draft || authMode === "oauth") && (!token || authMode === "bearer"), "invalid", 400)
    const server: Stored = { id, endpoint, revision: revision ?? "", enabled: false, authMode }
    if (authMode === "bearer") {
      check(token !== null, "invalid", 400)
      if (!token) {
        check(previous?.secret, "invalid", 400)
        check(previous.endpoint === endpoint)
        server.secret = previous.secret
      }
      check(this.#box.available, "encryption")
    } else if (authMode === "none") {
      check(!previous?.secret || token === null)
    } else if (draft) {
      const flow = this.#login.draft(admin, draft)
      check(flow.id === id && flow.endpoint === endpoint && flow.revision === revision, "expired")
      server.grant = flow.grant
    } else if (previous?.endpoint === endpoint) server.grant = previous.grant
    const current = () => {
      if (draft) this.#login.draft(admin, draft)
      return this.#find(id) === previous && admin.allowed()
    }
    return { server, current, previous }
  }

  async #discover(
    input: McpConnection & { login?: true; oauthOrigins?: string[] },
    admin: AdminRequest,
  ): Promise<McpDiscovery> {
    const { server, current, previous } = this.#candidate(input, admin)
    const { id, endpoint, authMode } = server
    const connection = { id, endpoint, authMode, revision: input.revision, draft: input.draft }
    const info = async (challenge?: McpChallenge): Promise<McpDiscovery> => {
      try {
        // An anonymous probe sends no token. Its OAuth proposal must use
        // the same registration as /oauth/start for the unchanged endpoint.
        const prior = previous?.endpoint === endpoint ? previous.grant : undefined
        const { oauth } = await this.#login.inspect(
          server,
          admin,
          current,
          server.grant ?? prior,
          input.oauthOrigins,
          challenge,
        )
        check(current())
        return input.draft ? { oauth, connection } : { oauth }
      } catch (error) {
        if (!(error instanceof ConfirmOrigin)) throw error
        check(current())
        const confirmed = input.oauthOrigins ?? []
        check(confirmed.length < 5, "limit")
        return {
          confirmOrigin: error.origin,
          oauthOrigins: confirmed,
          connection: { ...connection, authMode: "oauth" },
        }
      }
    }
    const reconnectDraft = () => input.draft && server.grant && this.#login.reconnect(server.grant)
    if (authMode === "oauth" && (input.login || !server.grant || reconnectDraft())) return info()
    const saved =
      previous &&
      previous.endpoint === endpoint &&
      previous.authMode === authMode &&
      input.token === undefined &&
      !input.draft
    const test = Symbol()
    if (saved) this.#tests.set(previous, test)
    const record = (count: number | null) => {
      check(current())
      if (saved && this.#tests.get(previous) === test) {
        previous.lastTest = { at: Date.now(), count }
        this.#kv.put(key, this.#servers)
      }
    }
    try {
      const tools = await this.#test(server, current, input.token ?? undefined)
      record(tools.length)
      return {
        tools,
        connection,
      }
    } catch (error) {
      record(null)
      // Show the rejected grant first. Retrying the draft then opens consent.
      if (error instanceof McpFailure && error.code === "unexpectedScope") throw error
      if (reconnectDraft()) return info()
      if (authMode === "none" && error instanceof McpChallenge && error.status === 401)
        return info(error)
      throw error
    }
  }

  async #test(server: Stored, current: () => boolean, token?: string) {
    const target = token
      ? { endpoint: server.endpoint, token }
      : await this.#target(server, current)
    return discoverMcp(
      target,
      async () => current(),
      (...args) => this.#recover(server, current, ...args),
    )
  }

  async #target(server: Stored, current: () => boolean): Promise<McpTarget> {
    const { endpoint, grant, secret, authMode } = server
    if (authMode === "none") return { endpoint }
    check(this.#box.available, "encryption")
    if (authMode === "oauth") {
      check(grant, "authentication", 502)
      const token = await this.#login.token(server, grant, current)
      return { endpoint, token, oauth: true }
    }
    check(secret, "encryption")
    const token = await this.#box.open(secret, binding(server)).catch(() => undefined)
    check(token, "encryption")
    return { endpoint, token }
  }

  async #recover(
    server: Stored,
    allowed: () => boolean,
    ...[rejected, status, retry, requestedScope]: Parameters<McpRecover>
  ) {
    if (!server.grant || !allowed()) return
    if (status === 403) {
      this.#login.requireConsent(server.grant, rejected, requestedScope)
      return
    }
    return this.#login.token(server, server.grant, allowed, rejected, retry)
  }

  #status(server: Stored) {
    if (!server.enabled || !validEndpoint(server.endpoint, "mcp")) return "stale"
    if (server.authMode === "none") return "ready"
    if (!this.#box.available) return "stale"
    if (server.authMode === "bearer") return server.secret ? "ready" : "stale"
    if (!server.grant) return "stale"
    return this.#login.reconnect(server.grant) ? "reconnect" : "ready"
  }

  snapshot() {
    return this.#servers
      .filter((s) => this.#status(s) === "ready")
      .map(({ id, revision }) => ({ id, revision }))
  }

  status(job: Snapshot, id: string) {
    const server = this.#find(id)
    if (
      !server ||
      job.grant === undefined ||
      !job.mcp?.some((s) => s.id === id && s.revision === server.revision)
    )
      return "stale"
    return this.#status(server)
  }

  async authorize(id: string, allowed: () => boolean) {
    const server = this.#find(id)
    if (server && allowed()) return this.#target(server, allowed)
  }

  async recover(id: string, allowed: () => boolean, ...args: Parameters<McpRecover>) {
    const server = this.#find(id)
    if (server) return this.#recover(server, allowed, ...args)
  }
}
