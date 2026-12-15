import type { AdminStatus, PasskeyAction } from "@narumitw/rise-contracts"
import type { Passkey } from "./passkeys"

const stateKey = "admin-auth"
export const sessionSeconds = 7 * 24 * 60 * 60
export const flowSeconds = 300

export type Policy = {
  marker: string
  enabled: boolean
  version: number
  prompted: boolean
  userID: string
  keys: Passkey[]
}

type Session = { credential: string | null; verified: number }
type Challenge = {
  action: string
  target: string
  challenge: string
  version: number
  expires: number
}

export function matches(actual: unknown, secret: string | undefined) {
  if (!secret || typeof actual !== "string" || !actual) return false
  const encoder = new TextEncoder()
  const a = encoder.encode(actual)
  const b = encoder.encode(secret)
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b)
}

function encode(buffer: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
}

export async function digest(id: string) {
  return encode(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))
}

async function markerFor(token: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(token),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  return encode(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("rise:admin-token:v1")),
  )
}

export class AdminSessions {
  #ready = false
  constructor(
    readonly storage: DurableObjectStorage,
    private readonly token: string,
  ) {}

  async initialize() {
    if (!this.token) return
    const marker = await markerFor(this.token)
    const { sql, kv } = this.storage
    // Only the Durable Object's deployment binding can signal a rotation. A request from an
    // older Worker must never be able to re-enable a disabled token.
    this.storage.transactionSync(() => {
      const previous = kv.get<Policy>(stateKey)
      const tables = sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('admin_sessions', 'admin_challenges')",
        )
        .toArray()
      if (previous === undefined) {
        if (tables.length) return
        sql.exec(`CREATE TABLE admin_sessions (
          id TEXT PRIMARY KEY, origin TEXT NOT NULL, credential TEXT, verified INTEGER NOT NULL, expires INTEGER NOT NULL
        )`)
        sql.exec(`CREATE TABLE admin_challenges (
          id TEXT PRIMARY KEY, origin TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
          challenge TEXT NOT NULL, version INTEGER NOT NULL, expires INTEGER NOT NULL
        )`)
        this.save({
          marker,
          enabled: true,
          version: 1,
          prompted: false,
          userID: crypto.randomUUID(),
          keys: [],
        })
      } else {
        if (
          tables.length !== 2 ||
          !previous ||
          typeof previous.marker !== "string" ||
          !/^[A-Za-z0-9+/]{43}=$/.test(previous.marker) ||
          !Number.isSafeInteger(previous.version) ||
          previous.version < 1 ||
          typeof previous.enabled !== "boolean" ||
          typeof previous.prompted !== "boolean" ||
          typeof previous.userID !== "string" ||
          !Array.isArray(previous.keys) ||
          (!previous.enabled && !previous.keys.length)
        )
          return
        if (previous.marker !== marker) {
          if (kv.get(`retired:${marker}`)) return
          kv.put(`retired:${previous.marker}`, true)
          sql.exec("DELETE FROM admin_sessions")
          sql.exec("DELETE FROM admin_challenges")
          this.save({ ...previous, marker, enabled: true, version: previous.version + 1 })
        }
      }
      this.#ready = true
    })
  }

  policy() {
    return this.#ready ? this.storage.kv.get<Policy>(stateKey) : undefined
  }

  save(policy: Policy) {
    this.storage.kv.put(stateKey, policy)
  }

  checkToken(policy: Policy, value: unknown) {
    return policy.enabled && matches(value, this.token)
  }

  session(policy: Policy, id: string, origin: string) {
    if (!id) return
    const session = this.storage.sql
      .exec<Session>(
        "SELECT credential, verified FROM admin_sessions WHERE id = ? AND origin = ? AND expires > ?",
        id,
        origin,
        Date.now(),
      )
      .toArray()[0]
    if (!session) return
    if (session.credential === null) return policy.enabled ? session : undefined
    if (
      policy.keys.some((key) => key.origin === origin && key.credential.id === session.credential)
    )
      return session
  }

  status(policy: Policy, id: string, origin: string): AdminStatus {
    const session = this.session(policy, id, origin)
    const keys = policy.keys.filter((k) => k.origin === origin)
    return {
      tokenEnabled: policy.enabled,
      hasPasskeys: keys.length > 0,
      session: session
        ? {
            method: session.credential === null ? "token" : "passkey",
            verifiedAt: session.verified,
            showPrompt: session.credential === null && !policy.prompted && !keys.length,
            passkeys: keys.map(({ credential, name, createdAt, lastUsedAt }) => ({
              id: credential.id,
              name,
              createdAt,
              lastUsedAt,
            })),
          }
        : null,
    }
  }

  signOut(id: string) {
    this.storage.sql.exec("DELETE FROM admin_sessions WHERE id = ?", id)
    this.storage.sql.exec("DELETE FROM admin_challenges WHERE id = ?", id)
  }

  signIn(oldID: string, id: string, origin: string, credential: string | null) {
    this.signOut(oldID)
    const now = Date.now()
    this.storage.sql.exec("DELETE FROM admin_sessions WHERE expires <= ?", now)
    this.storage.sql.exec(
      "INSERT INTO admin_sessions VALUES (?, ?, ?, ?, ?)",
      id,
      origin,
      credential,
      now,
      now + sessionSeconds * 1000,
    )
  }

  remove(policy: Policy, origin: string, id: string) {
    const keys = policy.keys.filter((k) => k.origin === origin)
    if (!keys.some((k) => k.credential.id === id) || (!policy.enabled && keys.length <= 1))
      return false
    policy.keys = policy.keys.filter((k) => k.credential.id !== id)
    policy.version++
    this.save(policy)
    this.storage.sql.exec("DELETE FROM admin_sessions WHERE credential = ?", id)
    return true
  }

  issue(id: string, origin: string, action: PasskeyAction, challenge: string, version: number) {
    const { sql } = this.storage
    const now = Date.now()
    sql.exec("DELETE FROM admin_challenges WHERE expires <= ?", now)
    if (
      action.action === "login" &&
      sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM admin_challenges WHERE action = 'login'")
        .one().n >= 128
    )
      return false
    sql.exec(
      "INSERT OR REPLACE INTO admin_challenges VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      origin,
      action.action,
      action.action === "remove" ? action.id : "",
      challenge,
      version,
      now + flowSeconds * 1000,
    )
    return true
  }

  consume(id: string, origin: string, action: PasskeyAction) {
    const row = this.storage.sql
      .exec<Challenge>(
        "DELETE FROM admin_challenges WHERE id = ? AND origin = ? RETURNING action, target, challenge, version, expires",
        id,
        origin,
      )
      .toArray()[0]
    if (
      !row ||
      row.expires <= Date.now() ||
      row.action !== action.action ||
      (action.action === "remove" && row.target !== action.id)
    )
      return
    return row
  }
}
