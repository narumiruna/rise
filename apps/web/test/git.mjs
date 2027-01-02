import assert from "node:assert/strict"
import { test } from "node:test"
import { createIntl } from "react-intl"
import { gitRequests } from "../src/git.ts"
import { message, messages } from "../src/i18n/messages.ts"

const initial = { enabled: true, revision: 0 }
const disabled = { enabled: false, revision: 1 }
const enabled = { enabled: true, revision: 2 }
const failure = (status) => new Response(null, { status })

function visit(...replies) {
  const calls = []
  const views = []
  let expired = 0
  const git = gitRequests(
    async (path, { method = "GET", body, signal }) => {
      calls.push({ path, method, body: body && JSON.parse(body), signal })
      const reply = replies.shift()
      if (reply instanceof Error || reply instanceof Response) throw reply
      return reply
    },
    (view) => views.push(view),
    () => expired++,
  )
  return {
    ...git,
    calls,
    views,
    get methods() {
      return calls.map((call) => call.method)
    },
    get view() {
      return views.at(-1)
    },
    get expired() {
      return expired
    },
  }
}

test("Git reads on entry and keeps the confirmed state during each single-flight toggle", async () => {
  const save = Promise.withResolvers()
  const page = visit(initial, save.promise, enabled)
  assert.equal(page.calls.length, 0)
  const load = page.run()
  assert.equal(page.view.pending, "auth.loading")
  assert.equal(page.view.settings, undefined)
  await load
  const saving = page.run(page.view.settings)
  assert.equal(page.view.pending, "git.saving")
  assert.deepEqual(page.view.settings, initial)
  await page.run(initial)
  await page.run()
  assert.equal(page.calls.length, 2)
  save.resolve(disabled)
  await saving
  assert.deepEqual(page.view.settings, disabled)
  assert.ok(page.view.saved)
  await page.run(page.view.settings)
  assert.deepEqual(page.view.settings, enabled)
  assert.ok(page.view.saved)
  assert.deepEqual(
    page.calls.map(({ path, method, body }) => [path, method, body]),
    [
      ["/api/agent/git", "GET", undefined],
      ["/api/agent/git", "PUT", { enabled: false, revision: 0 }],
      ["/api/agent/git", "PUT", { enabled: true, revision: 1 }],
    ],
  )
})

test("failed and malformed Git reads leave no switchable state", async () => {
  for (const reply of [
    failure(503),
    null,
    {},
    { enabled: "false", revision: 0 },
    ...[-1, 1.5, "0", Number.MAX_SAFE_INTEGER + 1].map((revision) => ({ enabled: true, revision })),
  ]) {
    const page = visit(reply, disabled)
    await page.run()
    assert.equal(page.view.pending, undefined)
    assert.equal(page.view.settings, undefined)
    await page.run()
    assert.deepEqual(page.view.settings, disabled)
    assert.deepEqual(page.methods, ["GET", "GET"])
  }
})

test("conflicts and ambiguous writes read once, without replaying or announcing success", async () => {
  for (const reply of [
    failure(409),
    failure(503),
    new TypeError("lost connection"),
    new SyntaxError("invalid JSON"),
    null,
    initial,
    { enabled: false, revision: 0 },
  ]) {
    const page = visit(reply, enabled)
    await page.run(initial)
    const error = reply?.status === 409 ? "git.conflict" : "git.unknown"
    const refreshing = page.views.at(-2)
    assert.equal(refreshing.pending, "auth.loading")
    assert.equal(refreshing.settings, undefined)
    assert.equal(refreshing.error, error)
    assert.deepEqual(page.view.settings, enabled)
    assert.equal(page.view.error, error)
    assert.ok(!page.view.saved)
    assert.deepEqual(page.methods, ["PUT", "GET"])
  }
})

test("a failed recovery read removes stale Git settings and retry only reads", async () => {
  const page = visit(failure(409), failure(503), disabled)
  await page.run(initial)
  assert.equal(page.view.error, "git.conflict")
  assert.equal(page.view.settings, undefined)
  assert.equal(page.view.pending, undefined)
  await page.run()
  assert.deepEqual(page.view.settings, disabled)
  assert.equal(page.view.error, undefined)
  assert.deepEqual(page.methods, ["PUT", "GET", "GET"])
})

test("a rejected Git write keeps the previous value; a 401 expires the active session", async () => {
  const rejected = visit(failure(400))
  await rejected.run(initial)
  assert.deepEqual(rejected.view, { settings: initial, error: "git.saveFailed" })
  assert.equal(rejected.calls.length, 1)
  for (const current of [undefined, initial]) {
    const page = visit(failure(401))
    await page.run(current)
    assert.equal(page.expired, 1)
    assert.equal(page.calls.length, 1)
  }
  const recovery = visit(failure(409), failure(401))
  await recovery.run(initial)
  assert.equal(recovery.expired, 1)
})

test("leaving Git suppresses late replies, session exits and recovery reads even if fetch ignores abort", async () => {
  for (const [current, result] of [
    [undefined, initial],
    [undefined, failure(401)],
    [initial, disabled],
    [initial, failure(401)],
    [initial, failure(409)],
    [initial, new TypeError("lost connection")],
  ]) {
    const delayed = Promise.withResolvers()
    const page = visit(delayed.promise)
    const pending = page.run(current)
    page.abort()
    assert.ok(page.calls[0].signal.aborted)
    if (result instanceof Response || result instanceof Error) delayed.reject(result)
    else delayed.resolve(result)
    await pending
    await page.run()
    assert.equal(page.calls.length, 1)
    assert.equal(page.views.length, 1)
    assert.equal(page.expired, 0)
  }
})

test("Git limits identify all five tools and the checkout limits in every locale", () => {
  for (const [locale, catalog] of Object.entries(messages)) {
    const intl = createIntl({ locale, messages: catalog })
    const limits = intl.formatMessage(message("git.cloneLimits"), { clone: "git_clone" })
    for (const text of [
      "git_clone",
      "GitHub",
      "8,192",
      "8 MiB",
      "24 MiB",
      "128 MiB",
      "1 GiB",
      "120",
    ])
      assert.match(limits, new RegExp(`(?<![0-9])${text}`), `${locale}: missing ${text}`)
    const local = { status: "git_status", diff: "git_diff", log: "git_log", branch: "git_branch" }
    const tools = intl.formatMessage(message("git.localTools"), local)
    for (const name of Object.values(local)) assert.ok(tools.includes(name))
  }
})
