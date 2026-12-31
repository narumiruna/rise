import assert from "node:assert/strict"
import { test } from "node:test"
import { login as codex } from "./codex.mjs"
import { passkey } from "./passkey.mjs"

const site = "https://rise.test"
const token = "test-admin"
const bearer = (value = token) => ({ Authorization: `Bearer ${value}`, Origin: null })
const approved = { id: 401, action: "approve" }
const anonymous = { tokenEnabled: true, hasPasskeys: false, session: null }
const denied = [400, 401, 403, 409]
const race = [200, 401, 403, 409]
const remove = (key) => ({ action: "remove", id: key.id })
const operation = (action) => (typeof action === "string" ? { action } : action)

function checkStatus({ session, ...rest }) {
  assert.deepEqual(Object.keys(rest).sort(), ["hasPasskeys", "tokenEnabled"])
  if (session === null) return
  assert.deepEqual(Object.keys(session).sort(), ["method", "passkeys", "showPrompt", "verifiedAt"])
  assert.ok(session.verifiedAt > 0)
  for (const key of session.passkeys) {
    assert.deepEqual(Object.keys(key).sort(), ["createdAt", "id", "lastUsedAt", "name"])
    assert.ok(key.createdAt > 0 && key.name.trim())
  }
}

export function registerAdminTests({
  restart,
  fetch,
  access,
  untilLogin,
  send,
  delivered,
  glm,
  encryption,
  privateMarkers,
  authMarkers,
  assertSealed,
}) {
  // Keep a separate cookie jar for each simulated browser. Clones let us replay
  // old cookies even after the original browser has rotated or cleared them.
  function browser(origin = site, jar = new Map()) {
    async function api(path, body, expected = 200, extra = {}, method = body ? "POST" : "GET") {
      const headers = new Headers()
      if (body) {
        headers.set("Origin", origin)
        headers.set("Content-Type", "application/json")
      }
      if (jar.size) headers.set("Cookie", Array.from(jar, ([k, v]) => `${k}=${v}`).join("; "))
      for (const [k, v] of Object.entries(extra)) {
        if (v === null) headers.delete(k)
        else headers.set(k, v)
      }
      const res = await fetch(`${origin}/api/${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
      })
      assert.ok(
        [expected].flat().includes(res.status),
        `${method} ${path} ${body?.action ?? ""}: ${res.status}, expected ${expected}`,
      )
      if (res.status !== 404) assert.equal(res.headers.get("Cache-Control"), "no-store")
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split(/;\s*/)
        const [name, value] = pair.split("=")
        const flow = name === "__Host-rise-flow"
        if (!flow) assert.equal(name, "__Host-rise")
        for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"])
          assert.ok(attrs.includes(flag))
        assert.doesNotMatch(line, /;\s*domain=/i)
        assert.ok(attrs.includes(`Max-Age=${value ? (flow ? 300 : 604800) : 0}`))
        if (!value) jar.delete(name)
        else {
          assert.ok(value.length >= 32 && !value.includes(token))
          jar.set(name, value)
          if (flow) authMarkers.add(value)
          else privateMarkers.push(value)
        }
      }
      const text = await res.text()
      assert.ok(
        !privateMarkers.some((marker) => text.includes(marker)),
        "Admin response leaked a secret",
      )
      if (!res.ok) return null
      const result = JSON.parse(text)
      if (path.startsWith("auth/") && path !== "auth/options") checkStatus(result)
      return result
    }

    async function options(action, extra) {
      const op = operation(action)
      const before = jar.get("__Host-rise-flow")
      const data = await api("auth/options", op, 200, extra)
      authMarkers.add(data.challenge)
      const rp = new URL(origin).hostname
      if (op.action === "login") {
        assert.notEqual(jar.get("__Host-rise-flow"), before)
        assert.deepEqual(data.allowCredentials ?? [], [])
      } else assert.equal(jar.get("__Host-rise-flow"), before)
      if (op.action === "register") {
        assert.equal(data.rp.id, rp)
        assert.equal(data.authenticatorSelection.residentKey, "required")
        assert.equal(data.authenticatorSelection.userVerification, "required")
      } else {
        assert.equal(data.rpId, rp)
        assert.equal(data.userVerification, "required")
      }
      return data
    }

    async function proof(key, action, overrides) {
      const credential = key.respond(await options(action), overrides)
      authMarkers.add(key.id)
      for (const value of Object.values(credential.response))
        if (typeof value === "string") authMarkers.add(value)
      return { ...operation(action), credential }
    }
    const verify = (body, status) => api("auth/verify", body, status)
    return {
      api,
      options,
      proof,
      verify,
      clone: (url = origin) => browser(url, new Map(jar)),
      get cookie() {
        return jar.get("__Host-rise")
      },
      status: () => api("auth/status"),
      token: (value = token) => api("auth/token", { token: value }),
      async register(name) {
        const key = await passkey(origin)
        const { session } = await verify({ ...(await proof(key, "register")), name })
        const added = session.passkeys.find((entry) => entry.id === key.id)
        assert.equal(added.lastUsedAt, null)
        if (name) assert.equal(added.name, name)
        return key
      },
      async login(key) {
        const before = jar.get("__Host-rise")
        const { session } = await verify(await proof(key, "login"))
        assert.notEqual(jar.get("__Host-rise"), before)
        assert.equal(session.method, "passkey")
        assert.ok(session.passkeys.find((entry) => entry.id === key.id).lastUsedAt > 0)
        return session
      },
    }
  }

  test("token sessions rotate, restore and sign out; only an acknowledged prompt is consumed", async () => {
    await restart("admin-sessions")
    const a = browser()
    const b = browser()
    assert.deepEqual(await a.status(), anonymous)
    await a.api("auth/token", { token: "wrong" }, 403)
    await a.api("auth/token", { token }, 400, { "Content-Type": "text/plain" })
    await a.api("auth/token", { token: "a".repeat(132000) }, 400)
    await a.api("auth/token", undefined, 405)
    await a.api("auth/status", {}, 405)
    await a.api("auth/prompt", {}, 401)
    await a.api("auth/options", { action: "register" }, 401)
    await a.api("auth/options", { action: "register" }, 401, bearer())
    await a.api("auth/token", { token }, 403, { Origin: null })
    assert.equal(a.cookie, undefined)
    const first = await a.token()
    assert.equal(first.session.method, "token")
    assert.equal(first.session.showPrompt, true)
    assert.deepEqual(first.session.passkeys, [])
    assert.ok(a.cookie)
    await a.api("auth/unknown", {}, 404)
    await a.api("auth/options", { action: "unknown" }, 400)
    await a.api("chats", undefined, 405, {}, "DELETE")
    await a.api("agent/login")
    for (const Origin of [null, "null", "https://rise.test.invalid", `${site}:8443`]) {
      await a.api("chats", approved, 403, { Origin })
      await a.api("agent", glm, 403, { Origin }, "PUT")
      await a.api("auth/prompt", {}, 403, { Origin })
      await a.api("auth/logout", {}, 403, { Origin })
    }
    assert.deepEqual(await a.api("chats"), [])
    assert.deepEqual(await a.api("chats", approved), [{ id: approved.id, paused: false }])
    assert.equal((await b.token()).session.showPrompt, true)
    assert.equal((await a.api("auth/prompt", {})).session.showPrompt, false)
    assert.equal((await b.api("auth/prompt", {})).session.showPrompt, false)
    await restart("admin-sessions")
    await assertSealed("admin-sessions", "admin-auth")
    assert.equal((await b.status()).session.showPrompt, false)
    const old = a.clone()
    assert.equal((await a.token()).session.showPrompt, false)
    assert.notEqual(a.cookie, old.cookie)
    await old.api("chats", undefined, 401)
    const copied = a.clone()
    assert.deepEqual(await a.api("auth/logout", {}), anonymous)
    assert.equal(a.cookie, undefined)
    assert.deepEqual(await copied.status(), anonymous)
    await copied.api("agent/login", undefined, 401)
    await b.api("chats")
  })

  test("WebAuthn trusts the exact routed HTTPS or localhost site, not forwarded or client claims", async () => {
    await restart("admin-origins")
    const other = "https://other.test"
    const forwarded = {
      "X-Forwarded-Host": "other.test",
      "X-Forwarded-Proto": "https",
      Forwarded: "host=other.test",
    }
    for (const origin of ["http://rise.test", "http://localhost.example"]) {
      await browser(origin).api("auth/token", { token }, 403, forwarded)
    }
    for (const origin of [
      "https://rise.owner.workers.dev",
      "https://admin.example.test:8443",
      "http://localhost:8787",
    ]) {
      const a = browser(origin)
      await a.api("auth/token", { token }, 403, { ...forwarded, Origin: other })
      await a.token()
      await a.clone(other).api("chats", undefined, 401)
      const key = await passkey(origin)
      const options = await a.options("register", forwarded)
      const wrong = { origin: other, rpId: "other.test" }
      await a.api(
        "auth/verify",
        { action: "register", credential: key.respond(options, wrong), ...wrong },
        denied,
        forwarded,
      )
      await a.verify(await a.proof(key, "register"))
      const b = browser(origin)
      const differentPort = new URL(origin)
      differentPort.port = "9000"
      await b.verify(await b.proof(key, "login", { origin: differentPort.origin }), denied)
      await b.verify(await b.proof(key, "login", { rpId: "other.test" }), denied)
      assert.equal(b.cookie, undefined)
      await b.login(key)
    }
  })

  test("registration binds the session and challenge; login binds the browser, key, user and counter", async () => {
    await restart("admin-passkeys")
    const a = browser()
    const b = browser()
    await a.token()
    await b.token()
    const key = await passkey(site)
    const wrong = await passkey(site)
    const start = await a.options("register")
    wrong.respond(start)
    assert.equal((await b.options("register")).user.id, start.user.id)
    const swapped = { action: "register", credential: key.respond(start) }
    await browser().verify(swapped, 401)
    await b.verify(swapped, denied)
    for (const overrides of [{ uv: false }, { origin: "https://other.test" }, { rpId: "test" }])
      await a.verify(await a.proof(key, "register", overrides), denied)
    assert.deepEqual(await browser().status(), anonymous)
    const registration = await a.proof(key, "register")
    await a.verify(registration)
    await a.verify(registration, denied)
    await a.verify(await a.proof(key, "register"), denied)
    assert.deepEqual(
      (await a.status()).session.passkeys.map((entry) => entry.id),
      [key.id],
    )
    assert.deepEqual(await browser().status(), { ...anonymous, hasPasskeys: true })
    const login = browser()
    const proof = await login.proof(key, "login")
    await browser().verify(proof, denied)
    const swappedFlow = browser()
    await swappedFlow.options("login")
    await swappedFlow.verify(proof, denied)
    const replay = login.clone()
    await login.verify(proof)
    await replay.verify(proof, denied)
    assert.equal(replay.cookie, undefined)
    await login.login(key) // Synced credentials can keep returning zero.
    const bad = browser()
    await bad.verify(await bad.proof(wrong, "login"), denied)
    const invalidSignature = await bad.proof(wrong, "login")
    invalidSignature.credential.id = invalidSignature.credential.rawId = key.id
    await bad.verify(invalidSignature, denied)
    for (const userHandle of [undefined, "YWJj"]) {
      const mismatch = await bad.proof(key, "login")
      mismatch.credential.response.userHandle = userHandle
      await bad.verify(mismatch, denied)
    }
    const noUV = await bad.proof(key, "login", { uv: false })
    await bad.verify(noUV, denied)
    assert.equal(bad.cookie, undefined)
    await login.verify(await login.proof(key, "login", { counter: 2 }))
    await bad.verify(await bad.proof(key, "login", { counter: 1 }), denied)
    assert.equal((await bad.status()).session, null)
  })

  test("challenges and recent verification expire in five minutes; reading a session cannot extend seven days", async () => {
    const state = "admin-time"
    const minute = 60_000
    const week = 7 * 24 * 60 * minute
    const at = (ms) =>
      restart(state, { CLOCK_OFFSET_MS: { type: "text", value: String(ms) } }, "admin-clock")
    await at(0)
    const a = browser()
    const b = browser()
    const c = browser()
    const initial = (await a.token()).session.verifiedAt
    const key = await a.register()
    await b.login(key)
    await c.token()
    const pending = await a.proof(await passkey(site), "register")
    const login = browser()
    const assertion = await login.proof(key, "login")
    const disable = await b.proof(key, "disable")
    await at(6 * minute)
    await login.verify(assertion, denied)
    await a.verify(pending, denied)
    await b.verify(disable, denied)
    assert.equal((await b.status()).tokenEnabled, true)
    await a.api("auth/options", { action: "register" }, 403)
    await b.api("auth/options", { action: "register" }, 403)
    assert.ok((await a.token()).session.verifiedAt > initial + 5 * minute)
    await a.register()
    const recent = await b.verify(await b.proof(key, "reauth"))
    assert.ok(recent.session.verifiedAt > initial + 5 * minute)
    await b.register()
    await at(week - minute)
    await c.api("chats")
    await at(week + minute)
    await c.api("chats", undefined, 401)
    await c.api("agent/git", undefined, 401)
    await c.api("agent/git", { enabled: false, revision: 0 }, 401, {}, "PUT")
    assert.equal((await c.status()).session, null)
  })

  const policy = { current: glm, allowed: [glm], thinkingLevel: "off" }
  test("Git settings: persistent, independent of model policy, and protected against stale writes", async () => {
    const state = "admin-git"
    await restart(state)
    const a = browser()
    const b = browser()
    await a.token()
    await b.token()
    const path = "agent/git"
    const initial = { enabled: true, revision: 0 }
    const disable = { enabled: false, revision: 0 }
    const off = { enabled: false, revision: 1 }
    const help = await send(412, 1, "/start")
    assert.match(help, /若管理員已啟用內建 Git 工具/)
    const model = await a.api("agent")
    assert.deepEqual(await a.api(path), initial)
    assert.deepEqual(await b.api(path), initial)
    await a.api(path, disable, 405)
    await a.api(path, disable, 403, { Origin: "https://other.test" }, "PUT")
    await b.api(path, disable, 403, { Origin: null }, "PUT")
    for (const body of [
      {},
      [],
      { enabled: true },
      { revision: 0 },
      { ...disable, extra: true },
      ...["false", null, 1].map((enabled) => ({ enabled, revision: 0 })),
      ...[-1, 0.5, "0", null, 2 ** 53].map((revision) => ({ enabled: false, revision })),
    ])
      await a.api(path, body, 400, {}, "PUT")
    assert.deepEqual(await a.api(path, initial, 200, {}, "PUT"), initial)
    const results = await Promise.all(
      [a, b].map((client) => client.api(path, disable, [200, 409], {}, "PUT")),
    )
    assert.deepEqual(results.filter(Boolean), [off])
    await b.api(path, initial, 409, {}, "PUT")
    assert.deepEqual(await a.api("agent"), model)
    await a.api("agent", policy, 200, {}, "PUT")
    assert.deepEqual(await a.api(path, off, 200, {}, "PUT"), off)
    await restart(state)
    assert.deepEqual(await a.api(path), off)
    assert.equal(await send(412, 2, "/help"), help)
    const on = { enabled: true, revision: 2 }
    assert.deepEqual(await browser().api(path, { ...off, enabled: true }, 200, bearer(), "PUT"), on)
    await b.api(path, off, 409, {}, "PUT")
    assert.deepEqual(await b.api(path), on)
    assert.deepEqual((await a.api("agent")).current, glm)
  })

  test("Git settings: invalid persisted state cannot grant Git access or be overwritten as new", async () => {
    const state = "admin-invalid-git"
    await restart(state, encryption, "legacy")
    const a = browser()
    await a.token()
    await a.api("chats", approved)
    await (await access()).corruptGitSettings()
    await restart(state)
    await a.api("agent/git", undefined, 503)
    await a.api("agent/git", { enabled: true, revision: 0 }, 503, {}, "PUT")
    const model = await (await access()).modelForChat(approved.id)
    assert.ok(model)
    assert.equal(model.gitRevision, undefined)
  })

  async function adminRoutes(client, headers, unauthorized = false) {
    for (const [path, method, body, status = 200] of [
      ["chats", "GET"],
      ["chats", "POST", approved],
      ["agent", "GET"],
      ["agent", "PUT", policy],
      ["agent/git", "GET"],
      ["agent/git", "PUT", { enabled: true, revision: 0 }],
      ["agent/login", "GET"],
      ["agent/providers", "POST", { action: "disconnect", id: "anthropic" }],
      ["agent/providers/check", "POST", { id: "openai" }],
      ["agent/providers/discover", "POST", { id: "openai" }, 400], // Not a custom endpoint.
      ["agent/codex", "GET"],
      ["agent/codex", "POST", {}],
      ["agent/codex", "DELETE", {}],
    ])
      await client.api(path, body, unauthorized ? 401 : status, headers, method)
  }

  test("switching token access requires fresh passkey proof and governs every admin route, not webhook or OAuth", async () => {
    const state = "admin-policy"
    await restart(state, {})
    const a = browser()
    const b = browser()
    const other = browser()
    await a.token()
    await other.token()
    await a.api("auth/options", { action: "disable" }, 409)
    const key = await a.register()
    await b.login(key)
    await adminRoutes(browser(), bearer())
    await adminRoutes(a, bearer("wrong"), true)
    await a.api("chats", undefined, 401, { Authorization: "Basic ignored" })
    await browser().api("auth/options", { action: "disable" }, 401, bearer())
    await a.api("auth/verify", { action: "disable", token }, denied)
    await a.verify({ ...(await a.proof(key, "reauth")), action: "disable" }, denied)
    await a.verify(await a.proof(key, "disable", { uv: false }), denied)
    const crossSession = await a.proof(key, "disable")
    await other.verify(crossSession, denied)
    assert.equal((await a.status()).tokenEnabled, true)
    const before = a.clone()
    const proof = await a.proof(key, "disable")
    // Begin uploads before disablement but finish them after the policy commits.
    const uploads = [
      { Authorization: `Bearer ${token}` },
      { Cookie: `__Host-rise=${other.cookie}` },
    ].map((headers) => {
      const { readable, writable } = new TransformStream()
      const writer = writable.getWriter()
      const response = fetch(`${site}/api/chats`, {
        method: "POST",
        headers: { ...headers, Origin: site, "Content-Type": "application/json" },
        body: readable,
        duplex: "half",
      })
      return { writer, response }
    })
    await Promise.all(
      uploads.map(({ writer }) => writer.write(Buffer.from(JSON.stringify(approved)))),
    )
    const disabled = await a.verify(proof)
    assert.equal(disabled.tokenEnabled, false)
    for (const { writer, response } of uploads) {
      await writer.close()
      assert.equal((await response).status, 401)
    }
    assert.equal(disabled.session.method, "passkey")
    assert.notEqual(a.cookie, before.cookie)
    await a.verify(proof, denied)
    await b.api("chats")
    await before.api("chats", undefined, 401)
    await other.api("chats", undefined, 401)
    await adminRoutes(browser(), bearer(), true)
    await adminRoutes(a, bearer(), true)
    await adminRoutes(a)
    await browser().api("auth/token", { token }, 403)
    await a.api("auth/token", { token }, 403)
    await a.api("auth/remove", { id: key.id, token }, 403)
    await a.api("auth/options", remove(key), 409)
    const webhook = await fetch(`${site}/telegram/RiseBot`, {
      method: "POST",
      headers: { Cookie: `__Host-rise=${a.cookie}` },
    })
    assert.equal(webhook.status, 403)
    await send(approved.id, 401, "passkey only")
    assert.equal((await delivered(approved.id, 401)).text, "Pi says passkey only")

    await restart(state)
    assert.deepEqual(await browser().status(), {
      session: null,
      hasPasskeys: true,
      tokenEnabled: false,
    })
    await browser().login(key)
    await a.api("chats", undefined, 401, bearer())
    const saved = codex.approved
    try {
      codex.approved = false
      await a.api("agent/providers", { action: "login", id: "openai-codex" })
      const pending = await untilLogin("pending", () => b.api("agent/login"))
      assert.equal(pending.code, "ABCD-1234")
      await a.api("agent/providers", {
        action: "cancel",
        id: pending.provider,
        operationId: pending.id,
      })
    } finally {
      codex.approved = saved
    }
    await b.verify({ ...(await b.proof(key, "enable")), action: "disable" }, denied)
    await b.verify({ ...(await b.proof(key, "reauth")), action: "enable" }, denied)
    assert.equal((await b.status()).tokenEnabled, false)
    assert.equal((await b.verify(await b.proof(key, "enable"))).tokenEnabled, true)
    await restart(state, {})
    await adminRoutes(browser(), bearer())
    await before.api("chats", undefined, 401)
    await other.api("chats", undefined, 401)
    await browser().token()
    await a.api("chats")
  })

  test("removal binds the target, revokes only its sessions and blocks outstanding and new logins", async () => {
    await restart("admin-remove")
    const owner = browser()
    await owner.token()
    const phone = await owner.register("Phone")
    const laptop = await owner.register()
    const a = browser()
    const b = browser()
    const c = browser()
    await a.login(phone)
    await b.login(phone)
    await c.login(laptop)
    const swapped = await c.proof(laptop, remove(phone))
    await c.verify({ ...swapped, id: laptop.id }, denied)
    await owner.api("auth/remove", { id: phone.id, token: "wrong" }, 403)
    await browser().api("auth/remove", { id: phone.id, token }, 401)
    assert.equal((await c.status()).session.passkeys.length, 2)
    const late = browser()
    const pending = await late.proof(phone, "login")
    const removed = await a.verify(await a.proof(laptop, remove(phone)))
    assert.equal(removed.session, null)
    assert.equal(a.cookie, undefined)
    await b.api("agent", undefined, 401)
    await late.verify(pending, denied)
    await late.verify(await late.proof(phone, "login"), denied)
    assert.deepEqual(
      (await c.status()).session.passkeys.map((key) => key.id),
      [laptop.id],
    )
    const empty = await owner.api("auth/remove", { id: laptop.id, token })
    assert.equal(empty.hasPasskeys, false)
    assert.equal(empty.session.showPrompt, false)
    await c.api("chats", undefined, 401)
    await restart("admin-remove")
    assert.equal((await browser().token()).session.showPrompt, false)
  })

  test("racing disable with last-key removal cannot leave both login methods unavailable", async () => {
    await restart("admin-disable-race")
    const a = browser()
    const b = browser()
    await a.token()
    await b.token()
    const key = await a.register()
    const disable = await a.proof(key, "disable")
    const drop = await b.proof(key, remove(key))
    const results = await Promise.all([a.verify(disable, race), b.verify(drop, race)])
    assert.equal(results.filter(Boolean).length, 1)
    const state = await browser().status()
    assert.notEqual(state.tokenEnabled, state.hasPasskeys)
    if (state.tokenEnabled) await browser().token()
    else await browser().login(key)
  })

  test("concurrent removals preserve a usable key until a verified re-enable", async () => {
    await restart("admin-remove-race")
    const a = browser()
    const b = browser()
    await a.token()
    const one = await a.register()
    const two = await a.register()
    await b.login(two)
    await a.verify(await a.proof(one, "disable"))
    const left = await a.proof(one, remove(one))
    const right = await b.proof(two, remove(two))
    const [first, second] = await Promise.all([a.verify(left, race), b.verify(right, race)])
    assert.notEqual(Boolean(first), Boolean(second))
    const survivor = first ? two : one
    const c = browser()
    assert.equal((await c.login(survivor)).passkeys.length, 1)
    await c.api("auth/options", remove(survivor), 409)
    await c.verify(await c.proof(survivor, "enable"))
    assert.deepEqual(await c.verify(await c.proof(survivor, remove(survivor))), anonymous)
    await browser().token()
  })

  test("missing bindings and corrupt policy never bootstrap token access or registration", async () => {
    const a = browser()
    for (const binding of [null, { type: "text", value: "" }]) {
      await restart("admin-unconfigured", { ADMIN_TOKEN: binding })
      await a.api("chats", undefined, 401, bearer())
      await a.api("auth/token", { token }, 503)
      await a.api("auth/options", { action: "register" }, 503)
    }
    await restart("admin-corrupt", encryption, "legacy")
    await a.token()
    await (await access()).corruptAdminPolicy()
    await restart("admin-corrupt")
    await a.api("chats", undefined, 401, bearer())
    await a.api("auth/token", { token }, 503)
    await a.api("auth/status", undefined, 503)
  })

  test("Bearer-only upgrade, rollback with rotation and re-upgrade preserve settings without reviving old authorization", async () => {
    const state = "admin-upgrade"
    const rotated = "test-admin-rotated"
    const next = { ...encryption, ADMIN_TOKEN: { type: "text", value: rotated } }
    const a = browser()
    await restart(state, encryption, "pre-auth")
    await a.api("chats", approved, 200, bearer())
    await a.api("agent", policy, 200, bearer(), "PUT")
    await restart(state)
    assert.deepEqual(await a.status(), anonymous)
    assert.equal((await a.token()).session.showPrompt, true)
    await a.api("auth/prompt", {})
    assert.deepEqual((await a.api("agent")).current, glm)
    assert.deepEqual(await a.api("chats"), [{ id: approved.id, paused: false }])
    const keep = await a.register()
    const revoked = await a.register()
    await a.api("auth/remove", { id: revoked.id, token })
    await a.verify(await a.proof(keep, "disable"))
    await restart(state, { ADMIN_TOKEN: null })
    await browser().api("chats", undefined, 401, bearer())
    await restart(state)
    assert.equal((await a.status()).tokenEnabled, false)
    await a.api("auth/token", { token: rotated }, 403)
    await a.api("chats", undefined, 401, bearer(rotated))
    const pending = browser()
    const proof = await pending.proof(keep, "login")
    await restart(state, next, "pre-auth")
    await a.api("chats", undefined, 401)
    await a.api("chats", undefined, 401, bearer())
    assert.deepEqual(await a.api("agent", undefined, 200, bearer(rotated)), policy)
    await a.api("chats", { ...approved, id: 402 }, 200, bearer(rotated))
    await restart(state, next)
    await a.api("chats", undefined, 401)
    await pending.verify(proof, denied)
    await a.api("auth/token", { token }, 403)
    await a.api("agent", undefined, 401, bearer())
    assert.deepEqual((await a.api("agent", undefined, 200, bearer(rotated))).current, glm)
    const restored = await a.token(rotated)
    assert.equal(restored.tokenEnabled, true)
    assert.deepEqual(
      restored.session.passkeys.map((key) => key.id),
      [keep.id],
    )
    assert.deepEqual(
      (await a.api("chats")).map(({ id }) => id),
      [401, 402],
    )
    await pending.verify(await pending.proof(revoked, "login"), denied)
    await pending.login(keep)
    const empty = await a.api("auth/remove", { id: keep.id, token: rotated })
    assert.equal(empty.session.showPrompt, false)
    await restart(state) // A stale deployment binding is not a new recovery event.
    await a.api("chats", undefined, 401, bearer())
    await a.api("auth/token", { token }, 503)
    await restart(state, next)
    await a.api("chats")
    await assertSealed(state, "admin-auth")
  })
}
