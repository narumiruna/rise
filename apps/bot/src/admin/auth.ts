import type { ModelAuth } from "@earendil-works/pi-ai"
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth"
import { createModels, ModelsError } from "@earendil-works/pi-ai/models"
import type { CodexStatus, ProviderLogin } from "@narumitw/rise-contracts"
import { authProvider } from "../agent/models"
import { type AuthEnv, Credentials } from "./credentials"

registerLazyOAuthFlows()
const codex = "openai-codex"
const kimi = "kimi-coding"
const xai = "xai"
const workers = "cloudflare-workers-ai"
const queuedKey = "provider-login"
const loginTimeout = 4 * 60_000

// Pi's Kimi flow bypasses AuthContext for these host overrides. Never send a
// device request or refresh token to a host selected by the environment.
function deviceFlow(id: string) {
  if (id === codex || id === xai) return true
  if (id !== kimi) return false
  const env = (globalThis as { process?: { env?: object } }).process?.env
  return !env || !("KIMI_CODE_OAUTH_HOST" in env || "KIMI_OAUTH_HOST" in env)
}

function verificationSite(id: string, value: string) {
  if (id === codex) return value === "https://auth.openai.com/codex/device"
  const url = new URL(value)
  return (
    value.length <= 2048 &&
    !url.username &&
    !url.password &&
    ((id === kimi && ["https://auth.kimi.com", "https://www.kimi.com"].includes(url.origin)) ||
      (id === xai && url.origin === "https://auth.x.ai"))
  )
}

// Pi wraps the provider error. Only a definitive rejected grant may remove a
// credential. Do not log or propagate the error: it can contain the response.
function revoked(id: string, error: unknown) {
  if (!(error instanceof ModelsError && error.code === "oauth" && error.cause instanceof Error))
    return false
  const message = error.cause.message
  if (id === xai)
    return /^xAI OAuth token refresh failed \(HTTP 40[013]\): invalid_grant\b/.test(message)
  if (id === codex) return /^OpenAI Codex token refresh failed \((400|401|403)\)/.test(message)
  return id === kimi && /^Kimi Code token refresh unauthorized \(status 40[013]\)/.test(message)
}

type RequestAuth = { apiKey: string; headers?: Record<string, string>; baseUrl?: string }

function requestAuth(id: string, auth: ModelAuth): RequestAuth | undefined {
  // Kimi's OAuth toAuth returns a bearer header instead of an apiKey.
  const bearer = id === kimi ? auth.headers?.Authorization?.match(/^Bearer (\S+)$/) : undefined
  const apiKey = auth.apiKey || bearer?.[1]
  if (!apiKey) return
  const headers: Record<string, string> = {}
  for (const [key, value] of Object.entries(auth.headers ?? {})) {
    if (value !== null) headers[key] = value
  }
  return { apiKey, headers: auth.headers ? headers : undefined, baseUrl: auth.baseUrl }
}

// One instance on ACCESS.getByName("admin") owns every credential and the
// single active login. No Pi store or interaction callback leaves the object.
export class ProviderAuth {
  #storage: DurableObjectStorage
  #credentials: Credentials
  #progress?: ProviderLogin
  #controller?: AbortController
  #codexRevoked = false

  constructor(storage: DurableObjectStorage, env: AuthEnv) {
    this.#storage = storage
    this.#credentials = new Credentials(storage, env)
    this.#progress = storage.kv.get<ProviderLogin>(queuedKey)
  }

  trackSecrets() {
    return this.#credentials.trackSecrets()
  }

  get encryptionAvailable() {
    return this.#credentials.encryptionAvailable
  }

  status(id: string, endpoint?: string) {
    if (id === workers)
      return {
        source: "binding" as const,
        revision: 0,
        secretAvailable: false,
        credentialUnreadable: false,
      }
    return this.#credentials.status(id, endpoint)
  }

  #models(id: string, login?: ProviderLogin | "apiKey") {
    const models = createModels({
      credentials: this.#credentials.scope(id, undefined, login),
      authContext: { env: async () => undefined, fileExists: async () => false },
    })
    const provider = authProvider(id)
    if (provider) models.setProvider(provider)
    return models
  }

  async setKey(id: string, key: string, endpoint?: string) {
    const value = key.trim()
    if (!this.encryptionAvailable || id === workers) return false
    const login = this.login()
    if (login?.provider === id && login.state !== "failed") return false
    const provider = authProvider(id)
    try {
      if (endpoint !== undefined) {
        if (!endpoint || provider) return false
        const store = this.#credentials.scope(id, endpoint, "apiKey")
        await store.modify(id, async () => ({ type: "api_key", key: value }))
      } else {
        if (!provider?.auth.apiKey?.login) return false
        await this.#models(id, "apiKey").login(id, "api_key", {
          prompt: async (prompt) => {
            if (prompt.type !== "secret") throw new Error("Unsupported credential prompt")
            return value
          },
          notify: () => {},
        })
      }
      if (login?.provider === id) this.cancel(id, login.id)
      return true
    } catch {
      return false
    }
  }

  useSecret(id: string) {
    return this.#credentials.useSecret(id)
  }

  async disconnect(id: string) {
    if (id === workers) return
    if (this.#progress?.provider === id) this.#clear()
    if (id === codex) this.#codexRevoked = false
    await this.#models(id).logout(id)
  }

  async check(id: string, endpoint?: string) {
    const { source, revision } = this.status(id, endpoint)
    if (!source) return false
    if (source === "binding") return endpoint === undefined
    try {
      if (endpoint !== undefined) {
        if (authProvider(id)) return false
        const credential = await this.#credentials.scope(id, endpoint).read(id)
        return credential?.type === "api_key" && this.status(id, endpoint).revision === revision
      }
      const result = await this.#models(id).checkAuth(id)
      return !!result && this.status(id).revision === revision
    } catch {
      return false
    }
  }

  async resolve(id: string, endpoint?: string): Promise<RequestAuth | undefined> {
    const { source, revision } = this.status(id, endpoint)
    if (!source) return
    if (source === "binding") return endpoint === undefined ? { apiKey: "binding" } : undefined
    if (source === "oauth" && !deviceFlow(id)) return
    try {
      if (endpoint !== undefined) {
        if (authProvider(id)) return
        const credential = await this.#credentials.scope(id, endpoint).read(id)
        if (
          credential?.type === "api_key" &&
          credential.key &&
          this.status(id, endpoint).revision === revision
        )
          return { apiKey: credential.key }
        return
      }
      const result = await this.#models(id).getAuth(id)
      if (result && this.status(id).revision === revision) return requestAuth(id, result.auth)
    } catch (error) {
      if (revoked(id, error) && this.status(id).revision === revision) {
        await this.disconnect(id)
        if (id === codex && this.status(id).revision === revision + 1) this.#codexRevoked = true
      }
    }
  }

  codexStatus(): CodexStatus {
    if (!this.encryptionAvailable || !authProvider(codex)?.auth.oauth)
      return { state: "unavailable" }
    const login = this.login()
    if (login?.provider === codex) {
      if (login.state === "pending" && login.code)
        return { state: "pending", code: login.code, expiresAt: login.expiresAt }
      return { state: login.state === "starting" ? "starting" : "failed" }
    }
    if (this.status(codex).source === "oauth") return { state: "connected" }
    return { state: this.#codexRevoked ? "failed" : "disconnected" }
  }

  login(): ProviderLogin | null {
    if (this.#progress && this.#progress.expiresAt <= Date.now()) this.#clear()
    return this.#progress ?? null
  }

  async start(provider: string) {
    const current = this.login()
    if (
      (current && current.state !== "failed") ||
      !this.encryptionAvailable ||
      !deviceFlow(provider) ||
      !authProvider(provider)?.auth.oauth ||
      this.#credentials.hasCredential(provider)
    )
      return false
    if (provider === codex) this.#codexRevoked = false
    const id = crypto.randomUUID()
    this.#progress = { id, provider, state: "starting", expiresAt: Date.now() + loginTimeout }
    this.#storage.kv.put(queuedKey, this.#progress)
    try {
      await this.#storage.setAlarm(Date.now())
      return true
    } catch {
      this.cancel(provider, id)
      return false
    }
  }

  cancel(provider: string, operationId: string) {
    const login = this.login()
    if (!login || login.id !== operationId || login.provider !== provider) return false
    this.#clear()
    return true
  }

  #clear() {
    this.#storage.kv.delete(queuedKey)
    this.#progress = undefined
    this.#controller?.abort()
    this.#controller = undefined
  }

  // Only the unstarted operation is durable. A restart during polling abandons
  // it rather than replaying the flow or persisting device codes and verifiers.
  async alarm() {
    const login = this.login()
    if (login?.state !== "starting" || this.#controller) return
    this.#storage.kv.delete(queuedKey)
    const { provider, id } = login
    const controller = new AbortController()
    this.#controller = controller
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(0, login.expiresAt - Date.now())),
    ])
    try {
      if (
        !deviceFlow(provider) ||
        !this.encryptionAvailable ||
        this.#credentials.hasCredential(provider)
      )
        throw new Error("Device login unavailable")
      await this.#models(provider, login).login(provider, "oauth", {
        signal,
        prompt: async (prompt) => {
          if (
            provider !== codex ||
            prompt.type !== "select" ||
            !prompt.options.some((option) => option.id === "device_code")
          )
            throw new Error("Device login unavailable")
          return "device_code"
        },
        notify: (event) => {
          signal.throwIfAborted()
          if (
            event.type !== "device_code" ||
            !verificationSite(provider, event.verificationUri) ||
            typeof event.userCode !== "string" ||
            !/^[a-z0-9_-]{1,64}$/i.test(event.userCode)
          )
            throw new Error("Unexpected login step")
          const expiresAt = Math.min(
            login.expiresAt,
            Date.now() + (event.expiresInSeconds ?? loginTimeout / 1000) * 1000,
          )
          Object.assign(login, {
            state: "pending",
            code: event.userCode,
            url: event.verificationUri,
            expiresAt,
          })
        },
      })
      if (this.#controller === controller) this.#clear()
    } catch {
      if (this.#controller === controller) {
        this.#controller = undefined
        this.#progress = { provider, id, state: "failed", expiresAt: login.expiresAt }
      }
    }
  }
}
