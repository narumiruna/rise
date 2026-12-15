import type { OAuthCredential } from "@earendil-works/pi-ai"
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth"
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex"
import type { CodexStatus } from "@narumitw/rise-contracts"

registerLazyOAuthFlows()
const oauth = openaiCodexProvider().auth.oauth
const credentialKey = "codex-credential"
const queuedKey = "codex-login"
const loginTimeout = 4 * 60_000
type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }

// One instance in the admin Durable Object coordinates all chat sessions.
export class CodexAuth {
  #key?: string
  #storage: DurableObjectStorage
  #login?: AbortController
  #progress?: CodexStatus
  #refresh?: Promise<string | undefined>
  #generation = 0

  constructor(storage: DurableObjectStorage, hex?: string) {
    this.#storage = storage
    if (hex && /^[0-9a-f]{64}$/i.test(hex)) this.#key = hex
  }

  status(): CodexStatus {
    if (!this.#key || !oauth) return { state: "unavailable" }
    if (this.#progress) return this.#progress
    const deadline = this.#storage.kv.get<number>(queuedKey)
    if (deadline && deadline > Date.now()) return { state: "starting" }
    return { state: this.#storage.kv.get(credentialKey) ? "connected" : "disconnected" }
  }

  async start() {
    const status = this.status()
    if (status.state !== "disconnected" && status.state !== "failed") return status
    this.#progress = undefined
    this.#storage.kv.put(queuedKey, Date.now() + loginTimeout)
    await this.#storage.setAlarm(Date.now())
    return this.status()
  }

  disconnect() {
    this.#generation++
    this.#login?.abort()
    this.#login = undefined
    this.#refresh = undefined
    this.#progress = undefined
    this.#storage.kv.delete(queuedKey)
    this.#storage.kv.delete(credentialKey)
    return this.status()
  }

  // The alarm keeps Pi's polling alive after the admin HTTP request completes.
  // Device codes are short-lived and never written to disk.
  async authorize() {
    const deadline = this.#storage.kv.get<number>(queuedKey)
    this.#storage.kv.delete(queuedKey)
    if (!oauth || !this.#key || !deadline) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remaining)])
    this.#login = controller
    this.#progress = { state: "starting" }
    try {
      const credential = await oauth.login({
        signal,
        prompt: async (prompt) => {
          if (
            prompt.type !== "select" ||
            !prompt.options.some((option) => option.id === "device_code")
          ) {
            throw new Error("Device login unavailable")
          }
          return "device_code"
        },
        notify: (event) => {
          if (event.type !== "device_code" || signal.aborted) return
          if (event.verificationUri !== "https://auth.openai.com/codex/device") {
            throw new Error("Unexpected verification site")
          }
          this.#progress = { state: "pending", code: event.userCode, expiresAt: deadline }
        },
      })
      const sealed = await this.#seal(credential)
      signal.throwIfAborted()
      this.#storage.kv.put(credentialKey, sealed)
      this.#progress = undefined
    } catch {
      // Provider exceptions can include raw OAuth responses.
      if (this.#login === controller) this.#progress = { state: "failed" }
    } finally {
      if (this.#login === controller) this.#login = undefined
    }
  }

  async #cryptoKey() {
    if (!this.#key) throw new Error("Missing encryption key")
    const bytes = Uint8Array.from(this.#key.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
    return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"])
  }

  async #seal(credential: OAuthCredential): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await this.#cryptoKey(),
      new TextEncoder().encode(JSON.stringify(credential)),
    )
    return { iv, data }
  }

  accessToken() {
    if (!this.#refresh) {
      const generation = this.#generation
      this.#refresh = this.#resolve(generation).finally(() => {
        if (this.#generation === generation) this.#refresh = undefined
      })
    }
    return this.#refresh
  }

  async #resolve(generation: number) {
    const sealed = this.#storage.kv.get<Sealed>(credentialKey)
    if (!oauth || !sealed || !this.#key) return
    try {
      const bytes = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: sealed.iv },
        await this.#cryptoKey(),
        sealed.data,
      )
      let credential: OAuthCredential = JSON.parse(new TextDecoder().decode(bytes))
      if (generation !== this.#generation) return
      if (credential.expires <= Date.now() + 60_000) {
        try {
          credential = await oauth.refresh(credential, AbortSignal.timeout(15_000))
        } catch (error) {
          // Pi exposes the HTTP status only in the error message. Do not discard
          // the encrypted grant for connectivity errors, rate limits or outages.
          if (
            error instanceof Error &&
            /^OpenAI Codex token refresh failed \((400|401|403)\)/.test(error.message)
          )
            throw error
          return
        }
        const next = await this.#seal(credential)
        // A concurrent disconnect must win over a late refresh response.
        if (generation !== this.#generation) return
        this.#storage.kv.put(credentialKey, next)
      }
      return credential.access
    } catch {
      if (generation === this.#generation) {
        this.disconnect()
        this.#progress = { state: "failed" }
      }
      return undefined
    }
  }
}
