import type { AuthOperationOptions, Credential, CredentialStore } from "@earendil-works/pi-ai"
import type { ProviderLogin } from "@narumitw/rise-contracts"

export type AuthEnv = Env & {
  ENCRYPTION_KEY?: string
  OPENAI_API_KEY?: string
  ANTHROPIC_API_KEY?: string
}

type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }
type Stored = { version: 1; revision: number } & (
  | { source: "secret" }
  | { source: null }
  | ({ source: "apiKey" | "oauth"; endpoint?: string } & Sealed)
)
type Legacy = { version: 0; revision: 0; source: "oauth"; endpoint?: undefined } & Sealed

const legacyKey = "codex-credential"
const codex = "openai-codex"
const encode = new TextEncoder()

function storageKey(id: string) {
  return `provider:${id}-credential`
}

function binding(id: string, endpoint: string | undefined, revision: number, source: string) {
  return encode.encode(JSON.stringify([1, id, endpoint ?? null, revision, source]))
}

function validate(credential: Credential, source: "apiKey" | "oauth") {
  if (source === "apiKey" && credential.type === "api_key" && credential.key) return
  if (
    source === "oauth" &&
    credential.type === "oauth" &&
    typeof credential.access === "string" &&
    credential.access &&
    typeof credential.refresh === "string" &&
    credential.refresh &&
    Number.isFinite(credential.expires)
  )
    return
  throw new Error("Invalid stored credential")
}

export class Credentials {
  #storage: DurableObjectStorage
  #key?: Uint8Array<ArrayBuffer>
  #secrets = new Map<string, string>()
  #writes = new Map<string, Promise<unknown>>()
  #unreadable = new Set<string>()

  constructor(storage: DurableObjectStorage, env: AuthEnv) {
    this.#storage = storage
    const hex = env.ENCRYPTION_KEY
    if (hex && /^[0-9a-f]{64}$/i.test(hex))
      this.#key = Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
    if (env.OPENAI_API_KEY?.trim()) this.#secrets.set("openai", env.OPENAI_API_KEY.trim())
    if (env.ANTHROPIC_API_KEY?.trim()) this.#secrets.set("anthropic", env.ANTHROPIC_API_KEY.trim())
  }

  // An operator can replace a Worker Secret between deployments. A new account
  // must not inherit queued messages or history from the previous secret.
  async trackSecrets() {
    for (const [id, key] of this.#secrets) {
      const record = this.#record(id)
      const slot = `provider:${id}-secret-digest`
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", encode.encode(`${id}:${key}`)),
      )
      const previous = this.#storage.kv.get<Uint8Array<ArrayBuffer>>(slot)
      if (previous && crypto.subtle.timingSafeEqual(previous, digest)) continue
      this.#storage.transactionSync(() => {
        this.#storage.kv.put(slot, digest)
        if (previous && (!record || record.source === "secret"))
          this.#storage.kv.put(storageKey(id), {
            version: 1,
            revision: (record?.revision ?? 0) + 1,
            source: "secret",
          })
      })
    }
  }

  get encryptionAvailable() {
    return !!this.#key
  }

  #record(id: string): Stored | Legacy | undefined {
    const current = this.#storage.kv.get<Stored>(storageKey(id))
    // Even a disconnected record supersedes all pre-upgrade data.
    if (current || id !== codex) return current
    const old = this.#storage.kv.get<Sealed>(legacyKey)
    if (old) return { ...old, version: 0, revision: 0, source: "oauth" }
  }

  // An unreadable grant still needs an explicit disconnect before a new login.
  hasCredential(id: string) {
    return !!this.#record(id)?.source
  }

  status(id: string, endpoint?: string) {
    const record = this.#record(id)
    const revision = record?.revision ?? 0
    const secretAvailable = endpoint === undefined && this.#secrets.has(id)
    let source: Stored["source"] = null
    if (!record || record.source === "secret") {
      if (secretAvailable) source = "secret"
    } else if (
      record.source &&
      record.endpoint === endpoint &&
      this.#key &&
      !this.#unreadable.has(id)
    ) {
      source = record.source
    }
    const credentialUnreadable =
      source === null && (record?.source === "apiKey" || record?.source === "oauth")
    return { source, revision, secretAvailable, credentialUnreadable }
  }

  #save(id: string, record: Stored) {
    this.#storage.transactionSync(() => {
      this.#storage.kv.put(storageKey(id), record)
      if (id === codex) {
        this.#storage.kv.delete(legacyKey)
        this.#storage.kv.delete("codex-login")
      }
    })
    this.#unreadable.delete(id)
  }

  #cryptoKey() {
    if (!this.#key) throw new Error("Missing encryption key")
    return crypto.subtle.importKey("raw", this.#key, "AES-GCM", false, ["encrypt", "decrypt"])
  }

  async #seal(
    id: string,
    endpoint: string | undefined,
    revision: number,
    credential: Credential,
  ): Promise<Stored> {
    const source = credential.type === "oauth" ? "oauth" : "apiKey"
    validate(credential, source)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const additionalData = binding(id, endpoint, revision, source)
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData },
      await this.#cryptoKey(),
      encode.encode(JSON.stringify(credential)),
    )
    return { version: 1, revision, source, endpoint, iv, data }
  }

  async #load(id: string, endpoint?: string): Promise<Credential | undefined> {
    const record = this.#record(id)
    if (!record || record.source === "secret") {
      const key = endpoint === undefined && this.#secrets.get(id)
      return key ? { type: "api_key", key } : undefined
    }
    if (!record.source) return
    if (record.endpoint !== endpoint || (endpoint !== undefined && record.source !== "apiKey"))
      throw new Error("Credential endpoint mismatch")
    const { version, source, revision, iv, data } = record
    let credential: Credential
    try {
      // No unbound ciphertext is valid outside the old Codex storage slot.
      if (
        version !== 1 &&
        !(version === 0 && id === codex && !this.#storage.kv.get(storageKey(id)))
      )
        throw new Error("Unknown credential format")
      const additionalData = version === 1 ? binding(id, endpoint, revision, source) : undefined
      const bytes = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData },
        await this.#cryptoKey(),
        data,
      )
      credential = JSON.parse(new TextDecoder().decode(bytes))
      validate(credential, source)
    } catch {
      // A bad encryption key is not a revoked grant. Preserve the original.
      if (this.#record(id)?.revision === revision) this.#unreadable.add(id)
      throw new Error("Credential unavailable")
    }
    if (version === 0) {
      const upgraded = await this.#seal(id, endpoint, revision, credential)
      // Another reader, a refresh or logout may already have won the migration.
      if (this.#record(id)?.version === 0) this.#save(id, upgraded)
    }
    return credential
  }

  async useSecret(id: string) {
    const { revision, secretAvailable, source } = this.status(id)
    if (!secretAvailable) return false
    if (source === "secret") return true
    try {
      // Don't replace a credential that the current deployment cannot decrypt.
      await this.scope(id).read(id)
      if (this.status(id).revision !== revision) return false
      this.#save(id, { version: 1, revision: revision + 1, source: "secret" })
      return true
    } catch {
      return false
    }
  }

  async #serialize<T>(id: string, fn: () => Promise<T>) {
    const previous = this.#writes.get(id) ?? Promise.resolve()
    const next = previous.then(fn, fn)
    this.#writes.set(id, next)
    try {
      return await next
    } finally {
      if (this.#writes.get(id) === next) this.#writes.delete(id)
    }
  }

  // A Pi operation sees exactly one provider, endpoint and account generation.
  // Every continuation checks its fence, including after network and crypto I/O.
  scope(id: string, endpoint?: string, login?: ProviderLogin | "apiKey"): CredentialStore {
    const { revision } = this.status(id, endpoint)
    const guard = (provider: string, options?: AuthOperationOptions) => {
      options?.signal?.throwIfAborted()
      if (provider !== id || this.status(id, endpoint).revision !== revision)
        throw new Error("Stale credential operation")
      if (login && login !== "apiKey" && login.expiresAt <= Date.now())
        throw new Error("Expired device login")
    }
    const read = async (provider: string, options?: AuthOperationOptions) => {
      guard(provider, options)
      const current = await this.#load(id, endpoint)
      guard(provider, options)
      return current
    }
    return {
      read,
      list: async (options) => {
        guard(id, options)
        const { source } = this.status(id, endpoint)
        return source ? [{ providerId: id, type: source === "oauth" ? "oauth" : "api_key" }] : []
      },
      modify: async (provider, fn, options) => {
        // Never hold the admin write path behind an in-flight OAuth refresh.
        if (login && this.#writes.has(id)) throw new Error("Credential update busy")
        return this.#serialize(id, async () => {
          const current = await read(provider, options)
          const next = await fn(current)
          guard(provider, options)
          if (!next) return current
          if (next.type !== (login === "apiKey" ? "api_key" : "oauth"))
            throw new Error("Unexpected credential type")
          const sealed = await this.#seal(id, endpoint, login ? revision + 1 : revision, next)
          guard(provider, options)
          this.#save(id, sealed)
          return next
        })
      },
      delete: async (provider, options) => {
        guard(provider, options)
        // Revoke synchronously rather than waiting for a suspended refresh. Its
        // old generation cannot commit or return a credential after this point.
        this.#save(id, { version: 1, revision: revision + 1, source: null })
        this.#writes.delete(id)
      },
    }
  }
}
