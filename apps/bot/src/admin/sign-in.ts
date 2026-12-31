import type { PasskeyAction } from "@narumitw/rise-contracts"
import { json, readJson } from "./json"
import { options, parseAction, verify } from "./passkeys"
import { type AdminSessions, digest, flowSeconds, type Policy, sessionSeconds } from "./sessions"

const verificationWindow = 5 * 60_000
const maxPasskeys = 32
const sessionCookie = "__Host-rise"
const flowCookie = "__Host-rise-flow"

function cookie(name: string, value: string, seconds: number) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`
}

async function cookieID(request: Request, name: string) {
  const part = request.headers
    .get("Cookie")
    ?.split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith(`${name}=`))
  return part ? digest(part.slice(name.length + 1)) : ""
}

async function ticket() {
  const value = crypto.randomUUID() + crypto.randomUUID()
  return { value, id: await digest(value) }
}

function reject(status: number) {
  return json({ error: status === 401 ? "Unauthorized" : "Request rejected" }, status)
}

// Use the exact URL routed to this Worker. Never broaden the RP to a parent domain or
// derive the expected origin from client data, Origin, Host overrides or forwarding headers.
export async function withAdmin(
  request: Request,
  store: AdminSessions,
  authorized: (body: unknown, session: string, allowed: () => boolean) => Promise<Response>,
) {
  const site = new URL(request.url)
  const { origin, pathname } = site
  const authorization = request.headers.get("Authorization")
  const authRoute = pathname.startsWith("/api/auth/")
  const id = authorization === null ? await cookieID(request, sessionCookie) : ""

  function allowed() {
    const policy = store.policy()
    if (!policy) return false
    if (authorization !== null)
      return authorization.startsWith("Bearer ") && store.checkToken(policy, authorization.slice(7))
    return !!store.session(policy, id, origin)
  }
  if (authRoute ? authorization !== null : !allowed()) return reject(401)
  if (authorization === null) {
    if (site.protocol !== "https:" && !(site.protocol === "http:" && site.hostname === "localhost"))
      return reject(403)
    if (authRoute && request.method !== (pathname === "/api/auth/status" ? "GET" : "POST"))
      return reject(405)
    if (pathname === "/api/chats" && !["GET", "POST"].includes(request.method)) return reject(405)
    if (request.method !== "GET" && request.headers.get("Origin") !== origin) return reject(403)
  }
  if (!authRoute) {
    if (!request.body) return authorized(undefined, id, allowed)
    const body = await readJson(request).catch(() => undefined)
    // The session or Bearer policy may have been revoked while the request was streaming.
    return allowed() ? authorized(body, id, allowed) : reject(401)
  }
  if (pathname === "/api/auth/status") {
    const policy = store.policy()
    return policy ? json(store.status(policy, id, origin)) : reject(503)
  }
  if (request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json")
    return reject(400)
  const body = await readJson<Record<string, unknown>>(request).catch(() => null)
  if (!body || typeof body !== "object" || Array.isArray(body)) return reject(400)
  const policy = store.policy()
  if (!policy) return reject(503)
  const session = store.session(policy, id, origin)
  if (pathname === "/api/auth/token") {
    if (!store.checkToken(policy, body.token)) return reject(403)
    const next = await ticket()
    const current = store.policy()
    if (!current || current.version !== policy.version || !current.enabled) return reject(403)
    return store.storage.transactionSync(() => signIn(store, current, origin, id, next, null))
  }
  if (pathname === "/api/auth/logout") {
    store.signOut(id)
    return signedOut(store, policy, origin)
  }
  if (pathname === "/api/auth/options" || pathname === "/api/auth/verify") {
    const action = parseAction(body)
    if (!action) return reject(400)
    if (action.action !== "login" && !session) return reject(401)
    if (
      action.action === "register" &&
      (!session || Date.now() - session.verified >= verificationWindow)
    )
      return reject(403)
    if (pathname === "/api/auth/options") return begin(store, policy, site, id, action)
    const flow = action.action === "login" ? await cookieID(request, flowCookie) : id
    return finish(store, policy, site, id, flow, action, body)
  }
  if (!session) return reject(401)
  if (pathname === "/api/auth/prompt") {
    if (!policy.prompted) {
      policy.prompted = true
      store.save(policy)
    }
    return json(store.status(policy, id, origin))
  }
  if (pathname === "/api/auth/remove") {
    const target = body.id
    if (typeof target !== "string") return reject(400)
    if (!store.checkToken(policy, body.token)) return reject(403)
    return store.storage.transactionSync(() => remove(store, policy, origin, id, target))
  }
  return reject(404)
}

function signIn(
  store: AdminSessions,
  policy: Policy,
  origin: string,
  id: string,
  next: Awaited<ReturnType<typeof ticket>>,
  credential: string | null,
) {
  store.signIn(id, next.id, origin, credential)
  const response = json(store.status(policy, next.id, origin))
  response.headers.set("Set-Cookie", cookie(sessionCookie, next.value, sessionSeconds))
  return response
}

function signedOut(store: AdminSessions, policy: Policy, origin: string) {
  const response = json(store.status(policy, "", origin))
  response.headers.set("Set-Cookie", cookie(sessionCookie, "", 0))
  return response
}

function remove(store: AdminSessions, policy: Policy, origin: string, id: string, target: string) {
  if (!store.remove(policy, origin, target)) return reject(409)
  const status = store.status(policy, id, origin)
  return status.session ? json(status) : signedOut(store, policy, origin)
}

async function begin(
  store: AdminSessions,
  policy: Policy,
  site: URL,
  id: string,
  op: PasskeyAction,
) {
  const keys = policy.keys.filter((k) => k.origin === site.origin)
  if (op.action === "register" ? policy.keys.length >= maxPasskeys : !keys.length)
    return reject(409)
  if (
    op.action === "remove" &&
    (!keys.some((k) => k.credential.id === op.id) || (!policy.enabled && keys.length === 1))
  )
    return reject(409)
  if ((op.action === "enable" && policy.enabled) || (op.action === "disable" && !policy.enabled))
    return reject(409)
  const flow = op.action === "login" ? await ticket() : null
  const data = await options(site, policy.userID, keys, op.action)
  if (!store.issue(flow?.id ?? id, site.origin, op, data.challenge, policy.version))
    return reject(429)
  const response = json(data)
  if (flow) response.headers.set("Set-Cookie", cookie(flowCookie, flow.value, flowSeconds))
  return response
}

async function finish(
  store: AdminSessions,
  before: Policy,
  site: URL,
  id: string,
  flow: string,
  op: PasskeyAction,
  body: Record<string, unknown>,
) {
  const { origin } = site
  const row = store.consume(flow, origin, op)
  if (!row || row.version !== before.version || !body.credential) return reject(403)
  const keys = before.keys.filter((k) => k.origin === origin)
  const credential = await verify(
    site,
    before.userID,
    keys,
    op.action,
    row.challenge,
    body.credential,
  ).catch(() => undefined)
  if (!credential) return reject(403)
  const next = op.action === "login" || op.action === "disable" ? await ticket() : null

  // Web Crypto yields to other requests. Re-read inside the transaction so a concurrent
  // logout, credential removal or policy change wins over a late verification result.
  return store.storage.transactionSync(() => {
    const policy = store.policy()
    if (!policy || row.version !== policy.version || row.expires <= Date.now()) return reject(403)
    const session = store.session(policy, id, origin)
    if (op.action !== "login" && !session) return reject(401)
    if (op.action === "register") {
      if (!session || Date.now() - session.verified >= verificationWindow) return reject(403)
      if (
        policy.keys.length >= maxPasskeys ||
        policy.keys.some((k) => k.credential.id === credential.id)
      )
        return reject(409)
      if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 32))
        return reject(400)
      const name = body.name?.trim() || `通行金鑰 ${credential.id.slice(0, 8)}`
      policy.keys.push({ credential, origin, name, createdAt: Date.now(), lastUsedAt: null })
      policy.prompted = true
      policy.version++
      store.save(policy)
      return json(store.status(policy, id, origin))
    }

    const key = policy.keys.find((k) => k.origin === origin && k.credential.id === credential.id)
    if (
      !key ||
      ((key.credential.counter || credential.counter) &&
        credential.counter <= key.credential.counter)
    )
      return reject(403)
    key.credential.counter = credential.counter
    key.lastUsedAt = Date.now()
    if (op.action === "remove") return remove(store, policy, origin, id, op.id)
    if (op.action === "enable" || op.action === "disable") {
      policy.enabled = op.action === "enable"
      policy.version++
      if (!policy.enabled)
        store.storage.sql.exec("DELETE FROM admin_sessions WHERE credential IS NULL")
    }
    store.save(policy)
    if (next && (op.action === "login" || session?.credential === null)) {
      return signIn(store, policy, origin, id, next, credential.id)
    }
    store.storage.sql.exec("UPDATE admin_sessions SET verified = ? WHERE id = ?", Date.now(), id)
    return json(store.status(policy, id, origin))
  })
}
