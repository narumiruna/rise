import type { McpConnection, McpOAuthRedirect, McpOAuthStart } from "@narumitw/rise-contracts"
import { z } from "zod"
import { discoverMcp, McpChallenge } from "../mcp-client"
import {
  beginLogin,
  type Credentials,
  check,
  discoverIssuer,
  finishLogin,
  McpFailure,
  type Pending,
  proposal,
  RejectedClient,
  refreshLogin,
  validateIssuer,
} from "./mcp-oauth"
import type { Sealed, SecretBox } from "./secret-box"
import { digest } from "./sessions"

export type AdminRequest = { session: string; origin: string; allowed(): boolean }
type Server = Pick<McpConnection, "id" | "endpoint" | "revision">
export type Grant = { slot: string; issuer: string; clientId: string }
type Flow = Server & {
  grant: Grant
  expires: number
  session: string
  origin: string
  path: string
  cancel?: string
  publicRegistration?: string
  reusedSlot?: string
  stateHash?: string
  draft?: string
}
type Record = {
  sealed: Sealed
  version: string
  reconnect?: boolean
  clientRejected?: boolean
  expires?: number
  renewable?: boolean
  requestedScope?: string
}
const flowsKey = "mcp-flows"
const callback = z.strictObject({
  path: z.string(),
  state: z.uuid(),
  iss: z.string().optional(),
  code: z.string().min(1).max(8192).optional(),
  error: z.string().optional(),
})

function binding({ id, endpoint }: Server, { issuer, clientId, slot }: Grant, purpose: string) {
  return new TextEncoder().encode(
    JSON.stringify(["mcp", purpose, id, endpoint, issuer, clientId, slot]),
  )
}

// Pending logins have their own encrypted slots. Only a successful save moves
// the slot into the server configuration. Replacing a grant never reuses it.
export class McpLogin {
  readonly #flows: Flow[]
  readonly #starting = new Set<string>()
  readonly #refresh = new Map<string, Promise<string>>()

  constructor(
    private readonly kv: SyncKvStorage,
    private readonly box: SecretBox,
    private readonly approved: string[],
  ) {
    this.#flows = kv.get<Flow[]>(flowsKey) ?? []
    this.prune()
  }

  #origins(endpoint: string) {
    return [new URL(endpoint).origin, ...this.approved]
  }

  prune() {
    for (const flow of [...this.#flows]) if (flow.expires <= Date.now()) this.clear(flow.id)
  }

  clear(id: string, keep?: Grant) {
    const index = this.#flows.findIndex((f) => f.id === id)
    if (index < 0) return
    const [flow] = this.#flows.splice(index, 1)
    if (flow.grant.slot !== keep?.slot) this.kv.delete(flow.grant.slot)
    this.kv.put(flowsKey, this.#flows)
  }

  cancel(admin: AdminRequest, cancel: string) {
    const flow = this.#flows.find((f) => f.cancel === cancel)
    check(flow && this.#valid(admin, flow), "expired")
    this.clear(flow.id)
  }

  draft(admin: AdminRequest, draft: string) {
    const flow = this.#flows.find((f) => f.draft === draft)
    check(flow && this.#valid(admin, flow), "expired")
    return flow
  }

  #valid(admin: AdminRequest, flow: Flow) {
    return (
      this.#flows.includes(flow) &&
      flow.session === admin.session &&
      flow.origin === admin.origin &&
      flow.expires > Date.now() &&
      admin.allowed()
    )
  }

  async #open<T>(server: Server, grant: Grant, sealed: Sealed, purpose: string): Promise<T> {
    try {
      return JSON.parse(await this.box.open(sealed, binding(server, grant, purpose)))
    } catch {
      throw new McpFailure("encryption")
    }
  }

  async #seal(server: Server, grant: Grant, credentials: Credentials): Promise<Record> {
    const sealed = await this.box.seal(JSON.stringify(credentials), binding(server, grant, "grant"))
    return {
      sealed,
      version: crypto.randomUUID(),
      expires: credentials.expires,
      renewable: !!credentials.refresh,
    }
  }

  async inspect(
    server: Server,
    admin: AdminRequest,
    current: () => boolean,
    prior?: Grant,
    challenge?: McpChallenge,
  ) {
    const { endpoint } = server
    if (!challenge) {
      try {
        await discoverMcp({ endpoint }, async () => current())
      } catch (error) {
        if (!(error instanceof McpChallenge)) throw error
        challenge = error
      }
    }
    const info = await discoverIssuer(
      endpoint,
      admin.origin,
      challenge?.header ?? "",
      this.#origins(endpoint),
      current,
    ).catch((error) => {
      if (error instanceof McpFailure || error?.name === "TimeoutError") throw error
      throw new McpFailure("authentication", 502)
    })
    const saved = prior && this.kv.get<Record>(prior.slot)
    if (saved?.clientRejected) return proposal(info)
    const client =
      prior && saved
        ? await this.#open<Credentials>(server, prior, saved.sealed, "grant")
        : undefined
    const flow = this.#flows.find((f) => f.id === server.id && f.endpoint === endpoint)
    const reuse =
      flow?.publicRegistration &&
      this.#valid(admin, flow) &&
      flow.publicRegistration === (await digest(JSON.stringify(info)))
    return proposal(info, client, reuse ? flow.grant.clientId : undefined, saved?.requestedScope)
  }

  async start(
    input: McpOAuthStart,
    admin: AdminRequest,
    current: () => boolean,
    prior?: Grant,
  ): Promise<McpOAuthRedirect> {
    const { id, endpoint, revision } = input
    check(this.box.available, "encryption")
    check(!this.#starting.has(id))
    const previous = this.#flows.find((f) => f.id === id)
    check(previous || this.#flows.length + this.#starting.size < 8, "limit")
    this.#starting.add(id)
    try {
      const live = () => current() && previous === this.#flows.find((f) => f.id === id)
      const plan = await this.inspect(input, admin, live, prior)
      check(live())
      const { pending, state, authorizationUrl } = await beginLogin(
        input,
        plan,
        this.#origins(endpoint),
        live,
      )
      const grant = {
        slot: `mcp-grant:${crypto.randomUUID()}`,
        issuer: pending.metadata.issuer,
        clientId: pending.clientInformation.client_id,
      }
      const sealed = await this.box.seal(JSON.stringify(pending), binding(input, grant, "pending"))
      const stateHash = await digest(state)
      const publicRegistration =
        !prior && !input.clientId && !pending.clientInformation.client_secret
          ? await digest(JSON.stringify(plan.info))
          : undefined
      check(live())
      this.clear(id)
      const cancel = crypto.randomUUID()
      this.#flows.push({
        cancel,
        id,
        endpoint,
        revision,
        grant,
        session: admin.session,
        origin: admin.origin,
        stateHash,
        publicRegistration,
        reusedSlot: plan.client && !input.clientId ? prior?.slot : undefined,
        path: new URL(pending.redirectUrl).pathname,
        expires: Date.now() + 600000,
      })
      this.kv.put(grant.slot, { sealed })
      this.kv.put(flowsKey, this.#flows)
      return { authorizationUrl, cancel }
    } finally {
      this.#starting.delete(id)
    }
  }

  async finish(input: unknown, admin: AdminRequest, allowed: (server: Server) => boolean) {
    const { data } = callback.safeParse(input)
    check(data, "expired")
    const hash = await digest(data.state)
    const flow = this.#flows.find((f) => f.stateHash === hash)
    check(flow && this.#valid(admin, flow) && data.path === flow.path, "expired")
    // Consume before the first await. A rejected or interrupted exchange
    // requires a fresh browser authorization, never a second code submission.
    delete flow.stateHash
    this.kv.put(flowsKey, this.#flows)
    const current = () => this.#valid(admin, flow) && allowed(flow)
    try {
      check(current() && data.error === undefined && data.code, "expired")
      const { grant } = flow
      const record = this.kv.get<Record>(grant.slot)
      check(record, "expired")
      const pending = await this.#open<Pending>(flow, grant, record.sealed, "pending")
      check(pending.redirectUrl === admin.origin + data.path, "expired")
      const credentials = await finishLogin(
        pending,
        data.code,
        data.iss,
        this.#origins(flow.endpoint),
        current,
      )
      const next = await this.#seal(flow, grant, credentials)
      check(current(), "expired")
      delete flow.cancel
      flow.draft = crypto.randomUUID()
      this.kv.put(grant.slot, next)
      this.kv.put(flowsKey, this.#flows)
      return { draft: flow.draft }
    } catch (error) {
      // A denied login can retry the public registration within the original
      // window. Always erase the verifier and any confidential client data.
      if (this.#flows.includes(flow)) {
        if (error instanceof RejectedClient && flow.reusedSlot && current()) {
          // A failed sign-in must not overwrite or disconnect the active grant.
          const saved = this.kv.get<Record>(flow.reusedSlot)
          if (saved) this.kv.put(flow.reusedSlot, { ...saved, clientRejected: true })
        }
        if (flow.publicRegistration && !(error instanceof RejectedClient))
          this.kv.delete(flow.grant.slot)
        else this.clear(flow.id)
      }
      throw error
    }
  }

  needsScope(grant: Grant) {
    return !!this.kv.get<Record>(grant.slot)?.requestedScope
  }

  reconnect(grant: Grant) {
    const record = this.kv.get<Record>(grant.slot)
    return (
      !record ||
      !!record.reconnect ||
      (!record.renewable && (record.expires ?? Infinity) <= Date.now())
    )
  }

  async token(
    server: Server,
    grant: Grant,
    allowed: () => boolean,
    rejected?: string,
    retry = true,
    requestedScope?: string,
  ): Promise<string> {
    const { slot } = grant
    const record = this.kv.get<Record>(slot)
    check(record && !record.reconnect, "authentication", 502)
    const credentials = await this.#open<Credentials>(server, grant, record.sealed, "grant")
    const origins = this.#origins(server.endpoint)
    validateIssuer(credentials, origins)
    check(allowed())
    if (this.kv.get<Record>(slot)?.version !== record.version)
      return this.token(server, grant, allowed, rejected, retry, requestedScope)
    const running = this.#refresh.get(slot)
    if (running) return running
    const { access, refresh, expires } = credentials
    if (rejected ? rejected !== access : (expires ?? Infinity) > Date.now() + (refresh ? 30000 : 0))
      return access
    const update = async () => {
      try {
        check(retry && refresh, "authentication", 502)
        const next = await refreshLogin(credentials, origins, allowed)
        const replacement = await this.#seal(server, grant, next)
        // A disable keeps this slot, so persist a rotated token even if the
        // waiting turn was cancelled. Removal and replacement delete it.
        if (this.kv.get<Record>(slot)?.version === record.version) this.kv.put(slot, replacement)
        return next.access
      } catch (error) {
        if (
          error instanceof McpFailure &&
          error.code === "authentication" &&
          this.kv.get<Record>(slot)?.version === record.version
        )
          this.kv.put(slot, {
            ...record,
            version: crypto.randomUUID(),
            reconnect: true,
            clientRejected: error instanceof RejectedClient,
            // Keep only bounded OAuth scope tokens, never a challenge or credential.
            requestedScope:
              requestedScope &&
              requestedScope.length <= 2048 &&
              /^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/.test(requestedScope) &&
              !requestedScope.includes(access)
                ? requestedScope
                : undefined,
          })
        throw error
      }
    }
    const pending = update().finally(() => this.#refresh.delete(slot))
    this.#refresh.set(slot, pending)
    return pending
  }
}
