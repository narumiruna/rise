import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { duringScript, holdSandbox, scriptPrompt } from "./workspace.mjs"

const site = "https://rise.test"
const docs = "https://docs.example.com"
const issuer = "https://accounts.example.com"
const endpoint = `${docs}/mcp`
const connection = { id: "docs", endpoint, authMode: "oauth" }
const operation = 'return await tools.mcp_call({server:"docs",name:"lookup",arguments:{}})'
const token = (n) => `mock-mcp-access-${n}`
const refresh = (n) => `mock-mcp-renew-${n}`
const secret = "mock-mcp-client-secret"
const warning = "MCP 需要重新授權，無法確認操作結果。請先檢查外部服務，勿直接重試。"
let remote

export async function mcpOAuthOutbound(request) {
  const { origin, pathname } = new URL(request.url)
  remote.paths.push(pathname)
  const auth = request.headers.get("Authorization")
  if (request.method === "GET") {
    assert.equal(auth, null)
    if (pathname === "/meta" || pathname === "/.well-known/oauth-protected-resource")
      return Response.json({
        resource: remote.resource ?? endpoint,
        authorization_servers: [remote.issuer],
        scopes_supported: remote.resourceScopes ?? ["read", "write"],
      })
    if (
      pathname ===
      (remote.fallback
        ? "/.well-known/openid-configuration"
        : "/.well-known/oauth-authorization-server")
    )
      return Response.json({
        issuer: remote.issuer,
        authorization_endpoint: `${remote.issuer}/authorize`,
        token_endpoint: `${remote.issuer}/token`,
        registration_endpoint: remote.manual ? undefined : `${remote.issuer}/register`,
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        authorization_response_iss_parameter_supported: true,
        ...remote.override,
      })
    return new Response(null, { status: 404 })
  }
  if (pathname === "/register") {
    assert.equal(auth, null)
    assert.equal(origin, remote.issuer)
    const body = await request.json()
    remote.registrations.push(body)
    const scope = remote.registrationScope ?? body.scope
    remote.registeredScopes.push(scope)
    if (remote.refuse) return new Response("private upstream", { status: 403 })
    return Response.json({
      ...body,
      scope,
      redirect_uris: remote.wrongCallback ? [site] : body.redirect_uris,
      client_id: `generated-${remote.registrations.length}`,
    })
  }
  if (pathname === "/token") {
    const body = new URLSearchParams(await request.text())
    assert.equal(origin, remote.issuer)
    assert.equal(body.get("resource"), endpoint)
    if (remote.basic) {
      assert.equal(Buffer.from(auth.slice(6), "base64").toString(), remote.basic)
      assert.equal(body.has("client_secret"), false)
    } else if (remote.client)
      assert.equal(
        auth,
        `Basic ${Buffer.from(`manual:${remote.clientSecret ?? secret}`).toString("base64")}`,
      )
    else assert.equal(body.get("client_id"), remote.authorizingClient)
    const renewing = body.get("grant_type") === "refresh_token"
    if (renewing) {
      remote.renewals.push(body.get("refresh_token"))
      if (remote.delay) await wait(remote.delay)
      if (remote.hold) {
        remote.hold.started.resolve()
        await remote.hold.resume.promise
      }
      if (remote.refreshError)
        return Response.json(
          { error: remote.refreshError, error_description: "private upstream" },
          { status: remote.refreshError === "server_error" ? 503 : 400 },
        )
    } else {
      assert.equal(body.get("code"), "mock-mcp-code")
      assert.equal(body.get("redirect_uri"), remote.callback)
      assert.equal(
        createHash("sha256").update(body.get("code_verifier")).digest("base64url"),
        remote.challenge,
      )
      remote.exchanges++
      if (remote.exchangeError)
        return Response.json({ error: remote.exchangeError }, { status: 400 })
    }
    const serial = ++remote.serial
    return Response.json({
      token_type: "Bearer",
      access_token: token(serial),
      scope: remote.tokenScope,
      expires_in: remote.lifetime ?? 3600,
      refresh_token: remote.omitRefresh ? undefined : refresh(serial),
    })
  }
  assert.equal(request.url, endpoint)
  const { method, id, params } = await request.json()
  if (!auth) {
    const extra = remote.fallback ? "" : `, resource_metadata="${remote.metadataHost ?? docs}/meta"`
    return new Response(null, {
      status: 401,
      headers: { "WWW-Authenticate": `Bearer scope="${remote.challengeScope ?? "read"}"${extra}` },
    })
  }
  remote.authorized.push({ method, auth })
  const reply = (result) => Response.json({ jsonrpc: "2.0", id, result })
  if (method === "initialize")
    return reply({
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "docs", version: "1" },
    })
  if (method === "notifications/initialized")
    return new Response(null, { status: remote.expiredHandshake === auth ? 401 : 202 })
  if (method === "tools/list") {
    if (remote.holdList) await holdSandbox()
    if (remote.expired === auth) return new Response(null, { status: 401 })
    if (remote.listScope && !remote.granted.split(" ").includes(remote.listScope))
      return new Response(null, {
        status: 403,
        headers: {
          "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${remote.listScope}"`,
        },
      })
    return reply({
      tools: [
        { name: "lookup", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ],
    })
  }
  assert.equal(method, "tools/call")
  remote.calls++
  if (remote.scopes) {
    const { started, resume, scope } = remote.scopes[remote.calls - 1]
    started.resolve()
    await resume.promise
    return new Response(null, {
      status: 403,
      headers: { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${scope}"` },
    })
  }
  if (remote.holdCall) await holdSandbox()
  if (remote.rejectCall)
    return new Response(null, {
      status: remote.rejectCall,
      headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="write read"' },
    })
  return reply({ content: [{ type: "text", text: "Found document" }] })
}

export function registerMcpOAuthTests({
  access,
  fetch,
  api,
  admin,
  send,
  delivered,
  deliveries,
  rejectDelivery,
  requests,
  restart,
  assertSealed,
  encryption,
  sensitive,
}) {
  const env = encryption
  const server = async () => (await api("mcp")).servers[0]
  let state
  async function browser() {
    const login = await fetch(`${site}/api/auth/token`, {
      method: "POST",
      headers: { Origin: site, "Content-Type": "application/json" },
      body: JSON.stringify({ token: "test-admin" }),
    })
    assert.equal(login.status, 200)
    const Cookie = login.headers.get("Set-Cookie").split(";")[0]
    return async (path, body, status = 200, origin = site) => {
      const url = path === "logout" ? "auth/logout" : `agent/mcp${path}`
      const response = await fetch(`${site}/api/${url}`, {
        method: "POST",
        headers: { Cookie, Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      assert.ok(!sensitive(text), "Sensitive MCP response")
      assert.equal(
        response.status,
        status,
        `${path}: ${response.status} expected ${status} ${response.ok ? "" : text}`,
      )
      assert.equal(response.headers.get("cache-control"), "no-store")
      return JSON.parse(text)
    }
  }
  async function setup(name, bindings = env) {
    state = `mcp-oauth-${name}`
    remote = {
      issuer,
      paths: [],
      registrations: [],
      registeredScopes: [],
      renewals: [],
      exchanges: 0,
      serial: 0,
      authorized: [],
      calls: 0,
    }
    await restart(state, bindings, "mcp-clock")
    return browser()
  }
  async function start(post, revision, client = {}) {
    const { oauth } = await post("/discover", {
      ...connection,
      revision,
      login: true,
      oauthOrigins: [issuer],
      draft: client.draft,
    })
    assert.equal(oauth.issuer, remote.issuer)
    assert.equal(oauth.scope, remote.expectedScope ?? "read")
    const { authorizationUrl, cancel } = await post("/oauth/start", {
      ...connection,
      revision,
      fingerprint: oauth.fingerprint,
      oauthOrigins: oauth.oauthOrigins,
      ...client,
    })
    remote.cancel = cancel
    const url = new URL(authorizationUrl)
    assert.equal(url.origin, remote.issuer)
    const params = url.searchParams
    remote.authorizingClient = params.get("client_id")
    remote.granted = params.get("scope")
    remote.prompt = params.get("prompt")
    if (!remote.client) {
      const index = Number(remote.authorizingClient.split("-")[1]) - 1
      const registered = remote.registeredScopes[index].split(" ")
      for (const scope of remote.granted.split(" "))
        assert.ok(registered.includes(scope), "Client is not registered for the requested scope")
    }
    assert.equal(params.get("redirect_uri"), oauth.redirectUrl)
    assert.equal(params.get("scope"), remote.expectedScope ?? "read")
    assert.equal(params.get("resource"), endpoint)
    assert.equal(params.get("code_challenge_method"), "S256")
    remote.challenge = params.get("code_challenge")
    remote.callback = oauth.redirectUrl
    return {
      path: new URL(oauth.redirectUrl).pathname,
      state: params.get("state"),
      iss: remote.issuer,
      code: "mock-mcp-code",
    }
  }
  async function connect(post, revision, client) {
    const handle = await post("/oauth/finish", await start(post, revision, client))
    const { connection: tested, tools } = await post("/discover", handle)
    assert.equal(tools[0].name, "lookup")
    return (await post("", { ...tested, action: "save", enabled: true })).servers[0]
  }
  async function run(chat, update) {
    const prompt = scriptPrompt(update, operation)
    await send(chat, update, chat < 0 ? `@risebot ${prompt}` : prompt)
    return (await delivered(chat, update)).text
  }
  async function advance(seconds) {
    await (await access()).advance(seconds)
  }

  test("MCP OAuth: anonymous testing can propose a saved registration without sending credentials", async () => {
    const post = await setup("anonymous-review")
    remote.issuer = docs
    const saved = await connect(post)
    const input = { ...connection, revision: saved.revision }
    const before = remote.authorized.length
    const { oauth } = await post("/discover", { ...input, authMode: "none" })
    assert.equal(remote.authorized.length, before)
    assert.equal(oauth.registration, "registered")
    const { authorizationUrl } = await post("/oauth/start", {
      ...input,
      fingerprint: oauth.fingerprint,
    })
    assert.equal(new URL(authorizationUrl).searchParams.get("client_id"), "generated-1")
    assert.equal(remote.registrations.length, 1)
    assert.equal(remote.authorized.length, before)
    assert.deepEqual(await server(), saved)
  })

  test("MCP OAuth: review offline access before registration, exchange and renewal", async () => {
    const post = await setup("offline-access")
    remote.challengeScope = ""
    remote.resourceScopes = ["firecrawl:global"]
    remote.override = {
      scopes_supported: ["firecrawl:global", "offline_access"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
    }
    remote.tokenScope = remote.expectedScope = "firecrawl:global offline_access"
    const saved = await connect(post)
    assert.equal(remote.prompt, "consent")
    assert.equal(remote.registrations[0].scope, remote.expectedScope)
    await advance(3601)
    await post("/discover", { ...connection, revision: saved.revision })
    assert.deepEqual(remote.renewals, [refresh(1)])
    assert.equal(remote.authorized.at(-1).auth, `Bearer ${token(2)}`)
    assert.equal((await server()).reconnect, false)
  })

  test("MCP OAuth: offline access respects the challenge, issuer capabilities and consent fingerprint", async () => {
    const post = await setup("offline-review")
    const input = { ...connection, oauthOrigins: [issuer] }
    const review = async () => (await post("/discover", input)).oauth
    const initial = await review()
    assert.equal(initial.scope, "read")
    remote.override = { scopes_supported: ["read", "write", "offline_access", "openid"] }
    await post("/oauth/start", { ...input, fingerprint: initial.fingerprint }, 409)
    assert.equal(remote.registrations.length, 0)
    assert.equal((await review()).scope, "read offline_access")
    remote.challengeScope = "read offline_access"
    assert.equal((await review()).scope, "read offline_access")
    remote.challengeScope = ""
    remote.resourceScopes = []
    assert.equal((await review()).scope, "")
    remote.challengeScope = "read"
    remote.override.grant_types_supported = ["authorization_code"]
    assert.equal((await review()).scope, "read")
  })

  test("MCP OAuth: reject unexpected scopes at exchange and refresh without sharing the token", async () => {
    const post = await setup("unexpected-scope")
    const saved = await connect(post)
    const input = { ...connection, revision: saved.revision }
    remote.tokenScope = "read write"
    const callback = await start(post, saved.revision)
    const before = remote.authorized.length
    assert.deepEqual(await post("/oauth/finish", callback, 502), { error: "unexpectedScope" })
    assert.deepEqual(await server(), saved)
    await advance(3601)
    remote.override = { scopes_supported: ["read", "offline_access"] }
    remote.tokenScope = "read offline_access"
    assert.deepEqual(await post("/discover", input, 502), { error: "unexpectedScope" })
    assert.equal((await server()).reconnect, true)
    assert.equal(remote.authorized.length, before)
    remote.expectedScope = remote.tokenScope
    const next = await connect(post, saved.revision)
    assert.equal(next.reconnect, false)
    assert.equal(remote.registrations.length, 2)
  })

  test("MCP OAuth: draft refresh reports unexpected scopes before offering reauthorization", async () => {
    const post = await setup("draft-refresh-scope")
    remote.lifetime = 30
    const draft = await post("/oauth/finish", await start(post))
    remote.tokenScope = "read write"
    assert.deepEqual(await post("/discover", draft, 502), { error: "unexpectedScope" })
    assert.deepEqual(remote.renewals, [refresh(1)])
    assert.equal(remote.authorized.length, 0)
    const retry = await post("/discover", draft)
    assert.deepEqual(retry.connection, { ...connection, ...draft })
    assert.equal(retry.oauth.scope, "read")
    assert.equal(await server(), undefined)
    remote.lifetime = 3600
    remote.tokenScope = "read"
    assert.ok((await connect(post, undefined, draft)).enabled)
    assert.equal(remote.registrations.length, 1)
    assert.deepEqual(remote.renewals, [refresh(1)])
  })

  test("MCP OAuth: reserve space for offline access without enlarging the API scope budget", async () => {
    const post = await setup("offline-limit")
    const scope = "a".repeat(2048)
    remote.override = { scopes_supported: [scope, "offline_access"] }
    remote.challengeScope = scope
    remote.expectedScope = `${scope} offline_access`
    remote.tokenScope = `offline_access ${scope}`
    const saved = await connect(post)
    assert.equal(remote.registrations[0].scope, remote.expectedScope)
    await advance(3601)
    const input = { ...connection, revision: saved.revision }
    await post("/discover", input)
    assert.deepEqual(remote.renewals, [refresh(1)])
    remote.challengeScope = `${scope}b`
    const review = { ...input, login: true }
    assert.equal((await post("/discover", review, 409)).error, "limit")
    remote.override = undefined
    assert.equal((await post("/discover", review, 409)).error, "limit")
  })

  test("MCP OAuth: a long supported scope still permits a registered authorization URL", async () => {
    const post = await setup("long-scope")
    remote.expectedScope = remote.challengeScope = "a".repeat(2048)
    await connect(post)
    assert.equal(remote.registrations.length, 1)
    assert.equal(remote.exchanges, 1)
  })

  test("MCP OAuth: reject unsupported authorization URL sizes before registration", async () => {
    const post = await setup("long-query")
    remote.challengeScope = "%".repeat(2048)
    remote.override = { authorization_endpoint: `${issuer}/${"a".repeat(1800)}` }
    const input = { ...connection, oauthOrigins: [issuer] }
    const { oauth } = await post("/discover", input)
    const result = await post("/oauth/start", { ...input, fingerprint: oauth.fingerprint }, 409)
    assert.equal(result.error, "limit")
    assert.equal(remote.registrations.length, 0)
    assert.equal(remote.exchanges, 0)
  })

  test("MCP OAuth: discovery pins approved origins, resource, issuer, S256 and scopes before registration", async () => {
    let post = await setup("policy")
    const probe = { ...connection, authMode: "none" }
    const review = await post("/discover", probe)
    assert.deepEqual(review, { confirmOrigin: issuer, oauthOrigins: [], connection })
    assert.deepEqual(remote.paths, ["/mcp", "/meta"])
    await api("mcp/discover", { ...connection, oauthOrigins: [issuer] }, 403)
    for (const invalid of [
      "http://external.example.com",
      "https://localhost",
      "https://api.internal",
      "https://127.0.0.1",
      `${issuer}/token`,
    ])
      await post("/discover", { ...connection, oauthOrigins: [invalid] }, 400)
    assert.equal(remote.paths.length, 2)
    remote.issuer = "https://auth.local"
    await post("/discover", probe, 400)
    assert.deepEqual(remote.paths.slice(2), ["/mcp", "/meta"])
    remote.issuer = issuer
    const consent = { ...connection, login: true, oauthOrigins: [issuer] }
    const confirmed = await post("/discover", consent)
    assert.deepEqual(confirmed.oauth.oauthOrigins, [issuer])
    const external = "https://tokens.example.com"
    remote.override = { token_endpoint: `${external}/token` }
    assert.deepEqual(await post("/discover", consent), {
      confirmOrigin: external,
      oauthOrigins: [issuer],
      connection,
    })
    const next = await post("/discover", { ...consent, oauthOrigins: [issuer, external] })
    assert.deepEqual(next.oauth.oauthOrigins, [issuer, external])
    await post(
      "/oauth/start",
      { ...connection, oauthOrigins: [issuer], fingerprint: next.oauth.fingerprint },
      400,
    )
    assert.equal(remote.registrations.length, 0)
    remote.override = undefined
    remote.issuer = docs
    remote.fallback = true
    const { oauth } = await post("/discover", probe)
    assert.equal(oauth.registration, "dynamic")
    assert.ok(remote.paths.includes("/.well-known/oauth-protected-resource/mcp"))
    assert.ok(remote.paths.includes("/.well-known/openid-configuration"))
    assert.equal(remote.registrations.length, 0)
    const begin = { ...connection, fingerprint: oauth.fingerprint }
    await api("mcp/oauth/start", begin, 403)
    await post("/oauth/start", begin, 403, "https://other.test")
    for (const override of [
      { issuer: `${docs}/other` },
      { code_challenge_methods_supported: undefined },
      { code_challenge_methods_supported: ["plain"] },
    ]) {
      remote.override = override
      await post("/oauth/start", begin, 502)
    }
    remote.override = { token_endpoint: `${issuer}/token` }
    await post("/oauth/start", begin, 400)
    remote.override = { token_endpoint: `${docs}/unexpected` }
    await post("/oauth/start", begin, 409)
    remote.resource = `${docs}/other`
    await post("/discover", probe, 502)
    assert.equal(remote.registrations.length, 0)
    post = await setup("nokey", {})
    await post("/oauth/start", begin, 409)
    assert.deepEqual(remote.paths, [])
  })

  test("MCP OAuth: do not contact external metadata hosts until explicitly confirmed for that connection", async () => {
    const post = await setup("metadata")
    remote.metadataHost = issuer
    const { confirmOrigin } = await post("/discover", connection)
    assert.equal(confirmOrigin, issuer)
    assert.deepEqual(remote.paths, ["/mcp"])
    const { oauth } = await post("/discover", {
      ...connection,
      oauthOrigins: [issuer, "https://unused.example.com"],
    })
    assert.deepEqual(oauth.oauthOrigins, [issuer])
    assert.deepEqual(remote.paths.slice(1), [
      "/mcp",
      "/meta",
      "/.well-known/oauth-authorization-server",
    ])
    remote.paths = []
    const other = await post("/discover", { ...connection, id: "other" })
    assert.equal(other.confirmOrigin, issuer)
    assert.deepEqual(remote.paths, ["/mcp"])
    assert.equal(remote.registrations.length, 0)
  })

  test("MCP OAuth: session-bound callback and encrypted draft survive restart, only save publishes tools", async () => {
    const post = await setup("browser")
    const other = await browser()
    const response = await start(post)
    assert.equal(remote.registrations.length, 1)
    assert.deepEqual(remote.registrations[0].redirect_uris, [remote.callback])
    assert.equal(remote.registrations[0].application_type, "web")
    const page = await fetch(`${site}${response.path}?code=mock-mcp-code&state=${response.state}`)
    assert.equal(page.status, 200)
    assert.equal(page.headers.get("cache-control"), "no-store")
    assert.equal(page.headers.get("referrer-policy"), "no-referrer")
    assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'none'/)
    const html = await page.text()
    assert.ok(!html.includes(response.state) && !sensitive(html))
    assert.equal(remote.exchanges, 0)
    await restart(state, env, "mcp-clock")
    await other("/oauth/finish", response, 409)
    await post("/oauth/finish", { ...response, state: crypto.randomUUID() }, 409)
    await post("/oauth/finish", { ...response, path: "/different" }, 409)
    const draft = await post("/oauth/finish", response)
    await post("/oauth/finish", response, 409)
    assert.equal(remote.exchanges, 1)
    await restart(state, env, "mcp-clock")
    await assertSealed(state, endpoint)
    await other("/discover", draft, 409)
    const { connection: ready, tools } = await post("/discover", draft)
    assert.equal(tools.length, 1)
    assert.equal(await server(), undefined)
    await other("", { action: "save", ...ready, enabled: true }, 409)
    await post("", { action: "save", ...ready, enabled: true })
    await post("/discover", draft, 409)
    const saved = await server()
    assert.ok(saved.enabled && !saved.reconnect)
    const again = await start(post, saved.revision)
    assert.equal(remote.registrations.length, 1)
    const pending = await post("/oauth/finish", again)
    await post("/oauth/cancel", pending)
    await post("/discover", pending, 409)
    assert.deepEqual(await server(), saved)
    assert.equal(remote.calls, 0)
    assert.ok(remote.authorized.every((r) => r.auth === `Bearer ${token(1)}`))
  })

  test("MCP OAuth: rejection, bad issuer, expiry, logout and edits cannot commit stale authorizations", async () => {
    const post = await setup("stale")
    const saved = await connect(post)
    const begin = () => start(post, saved.revision)
    for (const change of [
      { error: "access_denied", code: undefined },
      { iss: undefined },
      { iss: docs },
    ]) {
      const response = await begin()
      await post("/oauth/finish", { ...response, ...change }, 409)
      await post("/oauth/finish", response, 409)
    }
    const expired = await begin()
    await advance(601)
    await post("/oauth/finish", expired, 409)
    assert.equal(remote.exchanges, 1)
    const invalid = await begin()
    remote.exchangeError = "invalid_grant"
    await post("/oauth/finish", invalid, 502)
    await post("/oauth/finish", invalid, 409)
    assert.equal(remote.exchanges, 2)
    assert.deepEqual(await server(), saved)
    const old = await begin()
    await post("", { action: "toggle", id: saved.id, revision: saved.revision, enabled: false })
    await post("/oauth/finish", old, 409)
    const stopped = await server()
    const signedOut = await start(post, stopped.revision)
    await post("logout", {})
    await post("/oauth/finish", signedOut, 401)
    assert.deepEqual(await server(), stopped)
    assert.equal(remote.exchanges, 2)
  })

  test("MCP OAuth: a pending login can only be cancelled by its original session", async () => {
    const post = await setup("cancel")
    const other = await browser()
    const response = await start(post)
    const { cancel } = remote
    assert.match(cancel, /^[a-f0-9-]{36}$/)
    assert.notEqual(cancel, response.state)
    await other("/oauth/cancel", { cancel }, 409)
    await restart(state, env)
    await post("/oauth/cancel", { cancel })
    await post("/oauth/finish", response, 409)
    assert.equal(remote.exchanges, 0)
    const next = await start(post)
    const discard = remote.cancel
    const staged = await post("/oauth/finish", next)
    await post("/oauth/cancel", { cancel: discard }, 409)
    assert.equal((await post("/discover", staged)).tools.length, 1)
    assert.equal(remote.exchanges, 1)
  })

  test("MCP OAuth: retry after denial reuses only the bound public registration", async () => {
    const post = await setup("retry")
    const declined = await start(post)
    await post("/oauth/finish", { ...declined, code: undefined, error: "access_denied" }, 409)
    await restart(state, env)
    const retry = await start(post)
    assert.notEqual(retry.state, declined.state)
    assert.equal(remote.registrations.length, 1)
    await post("/oauth/finish", declined, 409)
    await post("/oauth/finish", retry)
    assert.equal(remote.exchanges, 1)
  })

  test("MCP OAuth: denial reuses a public replacement only for the original session and window", async () => {
    const post = await setup("replace-public")
    const saved = await connect(post)
    const login = () => start(post, saved.revision)
    const decline = async () => {
      const response = await login()
      await post("/oauth/finish", { ...response, code: undefined, error: "access_denied" }, 409)
    }
    const rejected = await login()
    await post("/oauth/finish", { ...rejected, code: undefined, error: "unauthorized_client" }, 502)
    await decline()
    assert.equal(remote.registrations.length, 2)
    await restart(state, env, "mcp-clock")
    const input = { ...connection, revision: saved.revision, login: true }
    const other = await browser()
    assert.equal((await other("/discover", input)).oauth.registration, "dynamic")
    await advance(300)
    await decline()
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.authorizingClient, "generated-2")
    await advance(301)
    const fresh = await login()
    assert.equal(remote.registrations.length, 3)
    await post("/oauth/finish", { ...fresh, code: undefined, error: "unauthorized_client" }, 502)
    assert.deepEqual(await server(), saved)
    await connect(post, saved.revision)
    assert.equal(remote.authorizingClient, "generated-4")
    assert.equal(remote.exchanges, 2)
  })

  test("MCP OAuth: retrying expanded consent reuses the matching replacement, not the original client", async () => {
    const post = await setup("replace-scope")
    const { revision } = await connect(post)
    const input = { ...connection, revision }
    remote.listScope = "write"
    await post("/discover", input, 502)
    remote.expectedScope = "read write"
    const denied = await start(post, revision)
    await post("/oauth/finish", { ...denied, code: undefined, error: "access_denied" }, 409)
    remote.override = { authorization_endpoint: `${issuer}/other` }
    assert.equal((await post("/discover", { ...input, login: true })).oauth.registration, "dynamic")
    remote.override = undefined
    const replacement = await connect(post, revision)
    assert.equal(remote.authorizingClient, "generated-2")
    assert.equal(remote.registrations.length, 2)
    await restart(state, env, "mcp-clock")
    remote.challengeScope = "read write"
    await connect(post, replacement.revision)
    assert.equal(remote.authorizingClient, "generated-2")
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: a retried registration remembers the issuer's coverage without expanding consent", async () => {
    const post = await setup("client-coverage")
    remote.registrationScope = "read write"
    const pending = await start(post)
    await post("/oauth/finish", { ...pending, code: undefined, error: "access_denied" }, 409)
    const saved = await connect(post)
    assert.equal(remote.granted, "read")
    remote.challengeScope = "read write"
    remote.expectedScope = "read write"
    await connect(post, saved.revision)
    assert.equal(remote.authorizingClient, "generated-1")
    assert.equal(remote.registrations.length, 1)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: account switches and disconnection suppress an in-flight result", async () => {
    const post = await setup("account")
    let saved = await connect(post)
    await admin(763, "approve")
    for (const update of [737, 739]) {
      const offset = requests.length
      remote.holdCall = true
      await duringScript(
        () => send(763, update, scriptPrompt(update, operation)),
        async () => {
          if (update === 737) saved = await connect(post, saved.revision)
          else await post("/oauth/disconnect", { id: saved.id, revision: saved.revision })
          remote.holdCall = false
        },
      )
      await send(763, update + 1, "after change")
      assert.match((await delivered(763, update + 1)).text, /after change/)
      assert.ok(
        !deliveries.some((d) => d.chat_id === 763 && d.reply_parameters.message_id === update),
      )
      assert.doesNotMatch(JSON.stringify(requests.slice(offset)), /Found document/)
    }
    assert.equal(remote.calls, 2)
    assert.equal(remote.registrations.length, 1)
  })

  test("MCP OAuth: loss of the encryption key never falls back to anonymous access", async () => {
    const post = await setup("policy-change")
    const saved = await connect(post)
    const before = remote.paths.length
    for (const [bindings, status] of [
      [{}, 409],
      [{ ENCRYPTION_KEY: { type: "text", value: "cd".repeat(32) } }, 409],
    ]) {
      await restart(state, bindings)
      await post("/discover", { ...connection, revision: saved.revision }, status)
      assert.equal(remote.paths.length, before)
    }
    await restart(state, env)
    await post("/discover", { ...connection, revision: saved.revision })
    assert.equal(remote.exchanges, 1)
  })

  test("MCP OAuth: unavailable or rejected DCR supports pre-registration without revealing the client secret", async () => {
    const post = await setup("manual")
    const approved = { ...connection, oauthOrigins: [issuer] }
    const { oauth } = await post("/discover", approved)
    const attempt = { ...approved, fingerprint: oauth.fingerprint }
    remote.refuse = true
    assert.equal((await post("/oauth/start", attempt, 409)).error, "registration")
    remote.refuse = false
    remote.wrongCallback = true
    await post("/oauth/start", attempt, 409)
    remote.manual = true
    const info = (await post("/discover", approved)).oauth
    assert.equal(info.registration, "manual")
    await post("/oauth/start", { ...attempt, fingerprint: info.fingerprint }, 409)
    remote.client = true
    await connect(post, undefined, { clientId: "manual", clientSecret: secret })
    assert.equal(remote.registrations.length, 2)
    await restart(state, env, "mcp-clock")
    await assertSealed(state, endpoint)
    const saved = await server()
    await connect(post, saved.revision)
    assert.equal(remote.registrations.length, 2)
    assert.notEqual((await server()).revision, saved.revision)
  })

  test("MCP OAuth: form-encode reserved Basic credentials on exchange and refresh", async () => {
    const post = await setup("client-encoding")
    remote.manual = true
    remote.client = true
    remote.basic = "manual%3Aid+%2B:mock-mcp-%2B%3A+%26%25%C3%A9"
    const saved = await connect(post, undefined, {
      clientId: "manual:id +",
      clientSecret: "mock-mcp-+: &%é",
    })
    remote.expired = `Bearer ${token(1)}`
    const { tools } = await post("/discover", { ...connection, revision: saved.revision })
    assert.equal(tools.length, 1)
    assert.deepEqual(remote.renewals, [refresh(1)])
  })

  test("MCP OAuth: expiry during the save probe cannot replace a working grant", async () => {
    const post = await setup("expired-on-save")
    const saved = await connect(post)
    remote.omitRefresh = true
    remote.lifetime = 60
    const draft = await post("/oauth/finish", await start(post, saved.revision))
    const tested = await post("/discover", draft)
    remote.holdList = true
    let saving
    await duringScript(
      () => {
        saving = post("", { ...tested.connection, action: "save", enabled: true }, 502)
      },
      async () => {
        await advance(65)
      },
    )
    await saving
    remote.holdList = false
    assert.deepEqual(await server(), saved)
    const retry = await post("/discover", draft)
    assert.equal(retry.oauth.registration, "registered")
    assert.deepEqual(retry.connection, tested.connection)
    assert.deepEqual(await server(), saved)
    const callback = await start(post, saved.revision, draft)
    assert.equal(remote.registrations.length, 1)
    assert.deepEqual(await server(), saved)
    await post("/discover", draft, 409)
    const renewed = await post("/oauth/finish", callback)
    const ready = await post("/discover", renewed)
    assert.equal(ready.tools.length, 1)
    assert.deepEqual(await server(), saved)
    await post("/discover", { ...connection, revision: saved.revision })
    assert.equal(remote.authorized.at(-1).auth, `Bearer ${token(1)}`)
    const { servers } = await post("", { ...ready.connection, action: "save", enabled: true })
    assert.notEqual(servers[0].revision, saved.revision)
    assert.equal(servers[0].reconnect, false)
    assert.equal(remote.authorized.at(-1).auth, `Bearer ${token(3)}`)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: an expired token before the first listing offers a new login without publishing", async () => {
    const post = await setup("draft-expired")
    remote.omitRefresh = true
    remote.lifetime = 60
    const draft = await post("/oauth/finish", await start(post))
    await advance(65)
    const retry = await post("/discover", draft)
    assert.deepEqual(retry.connection, { ...connection, ...draft })
    assert.equal(retry.oauth.registration, "registered")
    assert.equal(await server(), undefined)
    assert.equal(remote.exchanges, 1)
    await connect(post, undefined, draft)
    assert.ok((await server()).enabled)
    assert.equal(remote.registrations.length, 1)
    assert.equal(remote.exchanges, 2)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: expired draft denial keeps the original public client and deadline", async () => {
    const post = await setup("expired-public-retry")
    remote.omitRefresh = true
    remote.lifetime = 60
    const draft = await post("/oauth/finish", await start(post))
    await advance(300)
    const retry = await start(post, undefined, draft)
    await post("/oauth/finish", { ...retry, code: undefined, error: "access_denied" }, 409)
    const input = { ...connection, login: true, oauthOrigins: [issuer] }
    assert.equal((await post("/discover", input)).oauth.registration, "registered")
    const again = await start(post)
    assert.equal(remote.authorizingClient, "generated-1")
    assert.equal(remote.registrations.length, 1)
    await post("/oauth/finish", { ...again, code: undefined, error: "access_denied" }, 409)
    await advance(301)
    assert.equal((await post("/discover", input)).oauth.registration, "dynamic")
    await connect(post)
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.exchanges, 2)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: rejecting a reused client after draft expiry still targets the saved registration", async () => {
    const post = await setup("expired-saved-reject")
    const saved = await connect(post)
    remote.omitRefresh = true
    remote.lifetime = 60
    const draft = await post("/oauth/finish", await start(post, saved.revision))
    await advance(70)
    const retry = await start(post, saved.revision, draft)
    assert.equal(remote.authorizingClient, "generated-1")
    await post("/oauth/finish", { ...retry, code: undefined, error: "unauthorized_client" }, 502)
    await restart(state, env, "mcp-clock")
    assert.deepEqual(await server(), saved)
    const { oauth } = await post("/discover", {
      ...connection,
      revision: saved.revision,
      login: true,
    })
    assert.equal(oauth.registration, "dynamic")
    await connect(post, saved.revision)
    assert.equal(remote.authorizingClient, "generated-2")
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: a rejected draft refresh excludes that public client from later logins", async () => {
    const post = await setup("draft-refresh-rejected")
    const saved = await connect(post)
    const draft = await post("/oauth/finish", await start(post, saved.revision))
    remote.refreshError = "invalid_client"
    remote.expired = `Bearer ${token(2)}`
    const retry = await post("/discover", draft)
    assert.equal(retry.oauth.registration, "dynamic")
    await post("/oauth/cancel", draft)
    assert.deepEqual(await server(), saved)
    const { oauth } = await post("/discover", {
      ...connection,
      revision: saved.revision,
      login: true,
    })
    assert.equal(oauth.registration, "dynamic")
    assert.equal(remote.registrations.length, 1)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: replace a rejected manual client without disconnecting the server", async () => {
    const post = await setup("replace-client")
    remote.manual = true
    remote.client = true
    const { revision } = await connect(post, undefined, {
      clientId: "manual",
      clientSecret: secret,
    })
    const input = { ...connection, revision }
    const before = (await post("/discover", { ...input, login: true })).oauth
    assert.equal(before.registration, "registered")
    remote.expired = `Bearer ${token(1)}`
    remote.refreshError = "invalid_client"
    await post("/discover", input, 502)
    await restart(state, env, "mcp-clock")
    assert.ok((await server()).reconnect)
    const after = (await post("/discover", { ...input, login: true })).oauth
    assert.equal(after.registration, "manual")
    await post("/oauth/start", { ...input, fingerprint: before.fingerprint }, 409)
    assert.equal((await server()).revision, revision)
    remote.clientSecret = "mock-mcp-new-secret"
    const updated = await connect(post, revision, {
      clientId: "manual",
      clientSecret: remote.clientSecret,
    })
    assert.ok(updated.enabled && !updated.reconnect)
    assert.notEqual(updated.revision, revision)
    assert.equal(remote.registrations.length, 0)
    assert.deepEqual(remote.renewals, [refresh(1)])
  })

  test("MCP OAuth: authorization callback rejection replaces a manual client without disconnecting", async () => {
    const post = await setup("callback-client")
    remote.manual = true
    remote.client = true
    const saved = await connect(post, undefined, { clientId: "manual", clientSecret: secret })
    const input = { ...connection, revision: saved.revision }
    const review = async () => (await post("/discover", { ...input, login: true })).oauth
    const before = await review()
    assert.equal(before.registration, "registered")
    const response = await start(post, saved.revision)
    const rejected = { ...response, code: undefined, error: "unauthorized_client" }
    const other = await browser()
    await other("/oauth/finish", rejected, 409)
    assert.equal((await review()).registration, "registered")
    const failure = await post("/oauth/finish", rejected, 502)
    assert.equal(failure.error, "authentication")
    await post("/oauth/finish", response, 409)
    assert.equal(remote.exchanges, 1)
    assert.deepEqual(await server(), saved)
    assert.equal((await review()).registration, "manual")
    await post("/oauth/start", { ...input, fingerprint: before.fingerprint }, 409)

    // The existing grant can still rotate tokens while a replacement is pending.
    remote.expired = `Bearer ${token(1)}`
    await post("/discover", input)
    assert.deepEqual(remote.renewals, [refresh(1)])
    await restart(state, env, "mcp-clock")
    assert.equal((await review()).registration, "manual")
    assert.equal((await server()).revision, saved.revision)
    remote.clientSecret = "mock-mcp-new-secret"
    const updated = await connect(post, saved.revision, {
      clientId: "manual",
      clientSecret: remote.clientSecret,
    })
    assert.notEqual(updated.revision, saved.revision)
    assert.ok(updated.enabled && !updated.reconnect)
    assert.equal(remote.exchanges, 2)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: authorization callback rejection discards a new or saved dynamic client", async () => {
    const post = await setup("callback-registration")
    const first = await start(post)
    await post("/oauth/finish", { ...first, code: undefined, error: "invalid_client" }, 502)
    assert.equal(remote.exchanges, 0)
    const saved = await connect(post)
    assert.equal(remote.registrations.length, 2)
    const retry = await start(post, saved.revision)
    await post("/oauth/finish", { ...retry, code: undefined, error: "unauthorized_client" }, 502)
    assert.equal(remote.exchanges, 1)
    assert.deepEqual(await server(), saved)
    await connect(post, saved.revision)
    assert.equal(remote.registrations.length, 3)
    assert.equal(remote.authorizingClient, "generated-3")
  })

  test("MCP OAuth: a late refresh cannot undo client rejection or hide required scopes", async () => {
    const post = await setup("callback-rotation")
    const { revision } = await connect(post)
    const input = { ...connection, revision }
    const retry = await start(post, revision)
    remote.expired = `Bearer ${token(1)}`
    remote.hold = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
    const refreshing = post("/discover", input)
    try {
      await Promise.race([
        remote.hold.started.promise,
        wait(4000, null, { ref: false }).then(() => assert.fail("refresh not reached")),
      ])
      await post("/oauth/finish", { ...retry, code: undefined, error: "unauthorized_client" }, 502)
    } finally {
      remote.hold.resume.resolve()
    }
    await refreshing
    assert.equal(remote.authorized.at(-1).auth, `Bearer ${token(2)}`)
    const review = async () => (await post("/discover", { ...input, login: true })).oauth
    assert.equal((await review()).registration, "dynamic")
    remote.listScope = "write"
    await post("/discover", input, 502)
    assert.equal((await review()).scope, "read write")
    remote.expectedScope = "read write"
    await connect(post, revision)
    assert.equal(remote.registrations[1].scope, remote.expectedScope)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: denial or an invalid callback cannot invalidate a registered client", async () => {
    const post = await setup("callback-validation")
    const saved = await connect(post)
    for (const change of [
      { code: undefined, error: "access_denied" },
      { code: undefined, error: "unauthorized_client", iss: undefined },
      { code: undefined, error: "unauthorized_client", iss: docs },
      { error: "unauthorized_client" },
    ]) {
      const response = await start(post, saved.revision)
      await post("/oauth/finish", { ...response, ...change }, 409)
      await post("/oauth/finish", response, 409)
      assert.deepEqual(await server(), saved)
    }
    assert.equal(remote.exchanges, 1)
    await connect(post, saved.revision)
    assert.equal(remote.registrations.length, 1)
  })

  test("MCP OAuth: a rejected registration is not reused after a failed exchange", async () => {
    const post = await setup("exchange-client")
    remote.exchangeError = "invalid_client"
    await post("/oauth/finish", await start(post), 502)
    remote.exchangeError = undefined
    const saved = await connect(post)
    assert.equal(remote.registrations.length, 2)
    const response = await start(post, saved.revision)
    remote.exchangeError = "unauthorized_client"
    await post("/oauth/finish", response, 502)
    assert.deepEqual(await server(), saved)
    const proposal = await post("/discover", {
      ...connection,
      revision: saved.revision,
      login: true,
    })
    assert.equal(proposal.oauth.registration, "dynamic")
    remote.exchangeError = undefined
    await connect(post, saved.revision)
    assert.equal(remote.registrations.length, 3)
  })

  test("MCP OAuth: an initial scope challenge returns an unshared draft for explicit step-up", async () => {
    const post = await setup("step-up")
    const other = await browser()
    remote.listScope = "write"
    const ticket = await post("/oauth/finish", await start(post))
    const challenge = await post("/discover", ticket)
    assert.deepEqual(challenge.connection, { ...connection, ...ticket })
    assert.equal(challenge.oauth.scope, "read write")
    assert.equal(challenge.oauth.registration, "dynamic")
    assert.equal(await server(), undefined)
    assert.equal(remote.registrations.length, 1)
    assert.equal(remote.exchanges, 1)
    const request = { ...challenge.connection, fingerprint: challenge.oauth.fingerprint }
    await other("/oauth/start", request, 409)
    await post("/oauth/start", { ...request, endpoint: `${docs}/other` }, 409)
    await restart(state, env, "mcp-clock")
    assert.deepEqual(await post("/discover", ticket), challenge)
    remote.expectedScope = "read write"
    const callback = await start(post, undefined, ticket)
    await post("/discover", ticket, 409)
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.registrations[1].scope, "read write")
    const updated = await post("/oauth/finish", callback)
    const result = await post("/discover", updated)
    assert.equal(result.tools.length, 1)
    assert.equal(await server(), undefined)
    await post("", { ...result.connection, action: "save", enabled: true })
    assert.ok((await server()).enabled)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: initial expanded consent survives denial only in the same session and metadata", async () => {
    const post = await setup("initial-denied")
    remote.listScope = "write"
    const ticket = await post("/oauth/finish", await start(post))
    const challenge = await post("/discover", ticket)
    remote.expectedScope = "read write"
    const denied = await start(post, undefined, ticket)
    await post("/oauth/finish", { ...denied, code: undefined, error: "access_denied" }, 409)
    await restart(state, env, "mcp-clock")
    const input = { ...connection, login: true, oauthOrigins: [issuer] }
    const other = await browser()
    assert.equal((await other("/discover", input)).oauth.scope, "read")
    remote.override = { authorization_endpoint: `${issuer}/different` }
    assert.equal((await post("/discover", input)).oauth.scope, "read")
    remote.override = undefined
    const { oauth } = await post("/discover", input)
    assert.equal(oauth.scope, challenge.oauth.scope)
    assert.equal(oauth.registration, "registered")
    assert.equal(await server(), undefined)
    await connect(post)
    assert.equal(remote.authorizingClient, "generated-2")
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.exchanges, 2)
    assert.equal(remote.calls, 0)
  })

  test("MCP OAuth: concurrent group and private turns refresh once, retain rotations and never replay dispatched calls", async () => {
    const post = await setup("rotation")
    // Issue the first token in the past. Restore real time before ChatSession schedules alarms.
    await advance(-3601)
    const saved = await connect(post)
    await admin(-761, "approve")
    await admin(762, "approve")
    await advance(3601)
    remote.hold = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
    const both = Promise.all([run(-761, 721), run(762, 722)])
    try {
      await Promise.race([
        remote.hold.started.promise,
        wait(4000, null, { ref: false }).then(() => assert.fail("refresh not reached")),
      ])
      await wait(40)
      assert.deepEqual(remote.renewals, [refresh(1)])
    } finally {
      remote.hold.resume.resolve()
    }
    for (const reply of await both) assert.match(reply, /Found document/)
    assert.equal(remote.calls, 2)
    assert.equal((await server()).revision, saved.revision)
    remote.omitRefresh = true
    remote.expired = `Bearer ${token(2)}`
    const check = { ...connection, revision: saved.revision }
    await post("/discover", check)
    remote.expired = `Bearer ${token(3)}`
    await post("/discover", check)
    assert.deepEqual(remote.renewals, [refresh(1), refresh(2), refresh(2)])
    remote.rejectCall = 401
    await send(762, 723, scriptPrompt(723, operation))
    for (let i = 0; i < 100 && !(await server()).reconnect; i++) await wait(20)
    assert.ok((await server()).reconnect)
    assert.equal(remote.calls, 3)
    remote.omitRefresh = false
    await connect(post, saved.revision)
    remote.rejectCall = 403
    await send(762, 724, scriptPrompt(724, operation))
    for (let i = 0; i < 100 && !(await server()).reconnect; i++) await wait(20)
    assert.ok((await server()).reconnect)
    assert.equal(remote.calls, 4)
    assert.equal(remote.renewals.length, 3)
    remote.expectedScope = "read write"
    const stale = await server()
    const { oauth } = await post("/discover", {
      ...connection,
      revision: stale.revision,
      login: true,
    })
    assert.equal(oauth.scope, remote.expectedScope)
    assert.equal(remote.exchanges, 2)
    assert.equal(remote.calls, 4)
    await connect(post, stale.revision)
    assert.equal(remote.registrations.length, 2)
    assert.equal(remote.registrations[1].scope, "read write")
    assert.equal(remote.calls, 4)
    remote.rejectCall = undefined
    assert.match(await run(762, 725), /Found document/)
    assert.equal(remote.calls, 5)
  })

  test("MCP OAuth: a late challenge cannot alter consent after reset, disable or account replacement", async () => {
    const post = await setup("stale-consent")
    const chat = 798
    await admin(chat, "approve")
    let saved = await connect(post)
    remote.rejectCall = 403
    remote.holdCall = true
    for (const update of [800, 803, 806]) {
      await duringScript(
        () => send(chat, update, scriptPrompt(update, operation)),
        async () => {
          if (update === 800) assert.match(await send(chat, update + 1, "/reset"), /歸零/)
          else if (update === 803) {
            for (const enabled of [false, true]) {
              const { id, revision } = saved
              ;[saved] = (await post("", { action: "toggle", id, revision, enabled })).servers
            }
          } else saved = await connect(post, saved.revision)
        },
      )
      await send(chat, update + 2, "still connected")
      assert.match((await delivered(chat, update + 2)).text, /still connected/)
      assert.ok(
        !deliveries.some((d) => d.chat_id === chat && d.reply_parameters.message_id === update),
      )
      assert.equal((await server()).reconnect, false)
      const info = await post("/discover", { ...connection, revision: saved.revision, login: true })
      assert.equal(info.oauth.scope, "read")
    }
    assert.equal(remote.calls, 3)
  })

  for (const order of ["private", "group", "revoked"]) {
    test(`MCP OAuth: concurrent challenges combine only current scopes (${order})`, async () => {
      const post = await setup(`consent-${order}`)
      const { revision } = await connect(post)
      const chats = [789, -790]
      const firstId = order === "private" ? 790 : order === "group" ? 792 : 794
      const ids = [firstId, firstId + 1]
      remote.scopes = ["write read", "delete read"].map((scope) => ({
        scope,
        started: Promise.withResolvers(),
        resume: Promise.withResolvers(),
      }))
      try {
        for (const [index, chat] of chats.entries()) {
          await admin(chat, "approve")
          const prompt = scriptPrompt(ids[index], operation)
          await send(chat, ids[index], chat < 0 ? `@risebot ${prompt}` : prompt)
          await Promise.race([
            remote.scopes[index].started.promise,
            wait(4000, null, { ref: false }).then(() => assert.fail("call not dispatched")),
          ])
        }
        const first = order === "group" ? 1 : 0
        const second = 1 - first
        remote.scopes[first].resume.resolve()
        assert.equal((await delivered(chats[first], ids[first])).text, warning)
        const login = { ...connection, revision, login: true }
        const initial = await post("/discover", login)
        if (order === "revoked") {
          await admin(chats[second], "pause")
          await admin(chats[second], "resume")
        }
        remote.scopes[second].resume.resolve()
        if (order === "revoked") {
          await send(-790, 796, "@risebot after revocation")
          assert.match((await delivered(-790, 796)).text, /after revocation/)
          assert.ok(
            !deliveries.some(
              (d) => d.chat_id === -790 && d.reply_parameters.message_id === ids[second],
            ),
          )
        } else {
          assert.equal((await delivered(chats[second], ids[second])).text, warning)
        }
        await restart(state, env, "mcp-clock")
        const { oauth } = await post("/discover", login)
        const expected =
          order === "revoked"
            ? "read write"
            : order === "group"
              ? "read delete write"
              : "read write delete"
        assert.equal(oauth.scope, expected)
        if (order !== "revoked")
          await post(
            "/oauth/start",
            { ...connection, revision, fingerprint: initial.oauth.fingerprint },
            409,
          )
        remote.expectedScope = expected
        await connect(post, revision)
        assert.equal(remote.calls, 2)
        assert.equal(remote.registrations.length, 2)
      } finally {
        for (const gate of remote.scopes) gate.resume.resolve()
      }
    })
  }

  for (const timing of ["during", "after"]) {
    test(`MCP OAuth: a scope challenge ${timing} another chat's refresh keeps both the new grant and the challenge`, async () => {
      const post = await setup(`challenge-${timing}`)
      const { revision } = await connect(post)
      const chat = 784
      const group = -785
      await admin(chat, "approve")
      await admin(group, "approve")
      const expires = await (await access()).grantExpiry()
      const update = timing === "during" ? 785 : 787
      remote.holdCall = true
      remote.rejectCall = 403
      try {
        await duringScript(
          () => send(chat, update, scriptPrompt(update, operation)),
          async () => {
            remote.lifetime = 7200
            remote.expired = `Bearer ${token(1)}`
            if (timing === "during")
              remote.hold = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
            const prompt = scriptPrompt(update + 1, 'return await tools.mcp_list({server:"docs"})')
            await send(group, update + 1, `@risebot ${prompt}`)
            if (remote.hold) {
              await Promise.race([
                remote.hold.started.promise,
                wait(4000, null, { ref: false }).then(() => assert.fail("refresh not reached")),
              ])
            } else {
              assert.match((await delivered(group, update + 1)).text, /lookup/)
            }
          },
        )
        if (remote.hold) {
          for (let i = 0; i < 100 && !(await server()).reconnect; i++) await wait(10)
          assert.ok((await server()).reconnect, "the challenge must stop new calls during refresh")
        }
      } finally {
        remote.hold?.resume.resolve()
      }
      assert.equal((await delivered(chat, update)).text, warning)
      if (remote.hold) await delivered(group, update + 1)
      assert.deepEqual(remote.renewals, [refresh(1)])
      await restart(state, env, "mcp-clock")
      assert.ok((await (await access()).grantExpiry()) > expires + 3500000)
      assert.ok((await server()).reconnect)
      const { oauth } = await post("/discover", { ...connection, revision, login: true })
      assert.equal(oauth.scope, "read write")
      assert.equal(remote.registrations.length, 1)
      remote.expectedScope = oauth.scope
      await connect(post, revision)
      assert.equal(remote.calls, 1)
      assert.equal(remote.registrations.length, 2)
    })
  }

  test("MCP: listing alone does not produce an operation warning when the model fails", async () => {
    const post = await setup("list-only")
    await connect(post)
    await admin(783, "approve")
    await send(
      783,
      783,
      scriptPrompt(783, '/* unsupported */ return await tools.mcp_list({server:"docs"})'),
    )
    assert.equal((await delivered(783, 783)).text, "目前無法取得回覆，請稍後再試。")
    assert.equal(remote.calls, 0)
  })

  for (const [name, code, update] of [
    ["model error", `/* unsupported */ ${operation}`, 781],
    [
      "turn limit",
      `/* repeat */ const n=(load('round')??0)+1;store('round',n);if(n===6){${operation}}`,
      782,
    ],
  ]) {
    test(`MCP: unanswered dispatch after ${name} never suggests repeating the operation`, async () => {
      const post = await setup(`unanswered-${update}`)
      await connect(post)
      const chat = update
      await admin(chat, "approve")
      if (update === 781) rejectDelivery()
      await send(chat, update, scriptPrompt(update, code))
      const { text } = await delivered(chat, update)
      assert.equal(remote.calls, 1)
      assert.match(text, /無法確認操作結果.*檢查外部服務.*勿直接重試/)
      assert.doesNotMatch(text, /請稍後再試|重新授權|Found document/)
    })
  }

  for (const status of [401, 403]) {
    test(`MCP OAuth: dispatched ${status} gives one safe Telegram warning without replay`, async () => {
      const post = await setup(`warning-${status}`)
      await connect(post)
      const chat = status === 401 ? 767 : -768
      const update = status === 401 ? 775 : 776
      await admin(chat, "approve")
      remote.rejectCall = status
      if (status === 401) rejectDelivery()
      const offset = requests.length
      assert.equal(await run(chat, update), warning)
      assert.ok((await server()).reconnect)
      assert.equal(requests.length - offset, 1)
      assert.equal(remote.calls, 1)
      assert.equal(remote.renewals.length, 0)
      assert.equal(
        deliveries.filter((d) => d.chat_id === chat && d.reply_parameters.message_id === update)
          .length,
        1,
      )
    })
  }

  test("MCP OAuth: expiry during dispatch reports uncertainty but cannot override lost chat access", async () => {
    const post = await setup("expiry-warning")
    remote.omitRefresh = true
    let saved
    const chat = 769
    await admin(chat, "approve")
    for (const update of [777, 779]) {
      await advance(-3601)
      saved = await connect(post, saved?.revision)
      const offset = requests.length
      remote.holdCall = true
      await duringScript(
        () => send(chat, update, scriptPrompt(update, operation)),
        async () => {
          await advance(3601)
          assert.ok((await server()).reconnect)
          if (update === 779) {
            await admin(chat, "pause")
            await admin(chat, "resume")
          }
        },
      )
      remote.holdCall = false
      await send(chat, update + 1, "after expiry")
      assert.match((await delivered(chat, update + 1)).text, /after expiry/)
      const replies = deliveries.filter(
        (d) => d.chat_id === chat && d.reply_parameters.message_id === update,
      )
      assert.deepEqual(
        replies.map((d) => d.text),
        update === 777 ? [warning] : [],
      )
      assert.doesNotMatch(JSON.stringify(requests.slice(offset)), /Found document/)
    }
    assert.equal(remote.calls, 2)
  })

  test("MCP OAuth: refresh once on a rejected initialized notification, never repeat the tool", async () => {
    const post = await setup("handshake-renew")
    const saved = await connect(post)
    await admin(812, "approve")
    remote.expiredHandshake = `Bearer ${token(1)}`
    remote.authorized.length = 0
    assert.match(await run(812, 812), /Found document/)
    assert.deepEqual(remote.renewals, [refresh(1)])
    assert.deepEqual(
      remote.authorized.map((r) => [r.method, r.auth]),
      [
        ["initialize", `Bearer ${token(1)}`],
        ["notifications/initialized", `Bearer ${token(1)}`],
        ["notifications/initialized", `Bearer ${token(2)}`],
        ["tools/list", `Bearer ${token(2)}`],
        ["tools/call", `Bearer ${token(2)}`],
      ],
    )
    assert.equal((await server()).reconnect, false)
    await restart(state, env, "mcp-clock")
    await post("/discover", { ...connection, revision: saved.revision })
    assert.equal(remote.authorized.at(-1).auth, `Bearer ${token(2)}`)
    assert.equal(remote.calls, 1)
    assert.deepEqual(remote.renewals, [refresh(1)])
  })

  test("MCP OAuth: expiration during the server permission check cannot start a refresh", async () => {
    const post = await setup("permission-timeout")
    await advance(-3601)
    await connect(post)
    await advance(3601)
    await admin(810, "approve")
    const stub = await access()
    await stub.blockDispatch(true)
    const before = remote.authorized.length
    await send(810, 810, scriptPrompt(810, `// @options: {"timeout_ms":400}\n${operation}`))
    assert.match((await delivered(810, 810)).text, /Script failed|timeout|timed out/i)
    assert.ok(await stub.released())
    assert.deepEqual(remote.renewals, [])
    assert.equal(remote.authorized.length, before)
    assert.equal(remote.calls, 0)
    assert.match(await run(810, 811), /Found document/)
    assert.deepEqual(remote.renewals, [refresh(1)])
    assert.equal(remote.calls, 1)
  })

  test("MCP OAuth: an expired script cannot dispatch after waiting for a token", async () => {
    const post = await setup("deadline")
    await advance(-3601)
    await connect(post)
    await advance(3601)
    await admin(765, "approve")
    remote.delay = 600
    const before = remote.authorized.length
    await send(765, 771, scriptPrompt(771, `// @options: {"timeout_ms":200}\n${operation}`))
    assert.match((await delivered(765, 771)).text, /Script failed|timeout|timed out/i)
    await wait(650)
    assert.deepEqual(remote.renewals, [refresh(1)])
    assert.equal(remote.authorized.length, before)
    assert.equal(remote.calls, 0)
    assert.match(await run(765, 772), /Found document/)
    assert.equal(remote.calls, 1)
  })

  test("MCP OAuth: transient errors preserve credentials; revoked or nonrenewable grants require login", async () => {
    const post = await setup("expired")
    const saved = await connect(post)
    const check = { ...connection, revision: saved.revision }
    await advance(3601)
    remote.refreshError = "server_error"
    await post("/discover", check, 502)
    assert.equal((await server()).reconnect, false)
    remote.refreshError = "invalid_grant"
    await post("/discover", check, 502)
    assert.equal((await server()).reconnect, true)
    remote.omitRefresh = true
    const active = await connect(post, saved.revision)
    await advance(3601)
    await post("/discover", { ...connection, revision: active.revision }, 502)
    assert.equal((await server()).reconnect, true)
    assert.deepEqual(remote.renewals, [refresh(1), refresh(1)])
  })

  test("MCP OAuth: disconnect during refresh cannot restore the old account after restart", async () => {
    const post = await setup("disconnect")
    const { revision } = await connect(post)
    await advance(3601)
    remote.hold = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
    const late = post("/discover", { ...connection, revision }, 409)
    try {
      await Promise.race([
        remote.hold.started.promise,
        wait(4000, null, { ref: false }).then(() => assert.fail("refresh not reached")),
      ])
      await post("/oauth/disconnect", { id: connection.id, revision })
    } finally {
      remote.hold.resume.resolve()
    }
    await late
    await restart(state, env, "mcp-clock")
    const stopped = await server()
    assert.ok(!stopped.enabled && stopped.reconnect)
    assert.notEqual(stopped.revision, revision)
    await post(
      "",
      { action: "toggle", id: stopped.id, revision: stopped.revision, enabled: true },
      502,
    )
    assert.equal(remote.renewals.length, 1)
  })

  test("MCP: a restricted draft is not upgraded to a globally enabled server", async () => {
    await setup("upgrade")
    await (await access()).seedRestricted()
    await restart(state, env)
    const stored = await server()
    assert.equal(stored.enabled, false)
    assert.ok(!("chatIds" in stored || "tools" in stored))
    assert.equal(remote.paths.length, 0)
  })
}
