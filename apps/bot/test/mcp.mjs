import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { clonePrompt, duringTransfer, serve, traffic } from "./git.mjs"
import { duringScript, holdSandbox, scriptPrompt } from "./workspace.mjs"

const origin = "https://mcp.example.com"
const connection = { id: "docs", endpoint: `${origin}/mcp`, authMode: "none" }
const bearer = { ...connection, authMode: "bearer" }
const token = "mock-mcp-bearer"
const save = { action: "save", ...connection, enabled: true }
const secured = { ...save, ...bearer, token }
const chat = 501
const group = -100501
const inputSchema = {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
}
const lookup = { name: "lookup", description: "Find a page", inputSchema }
const purge = { name: "purge", description: "Delete pages", inputSchema }
const catalog = Array.from({ length: 256 }, (_, i) => ({
  ...lookup,
  name: `tool${i}`,
  description: "wide catalog".repeat(10),
}))
const probe = ["initialize", "notifications/initialized", "tools/list"]
const stream = { "Content-Type": "text/event-stream" }
let remote

export async function mcpOutbound(request) {
  const { id, method, params } =
    request.method === "POST" ? await request.json() : { method: request.method }
  const { pathname } = new URL(request.url)
  const entry = {
    method,
    params,
    url: request.url,
    auth: request.headers.get("Authorization"),
    session: request.headers.get("Mcp-Session-Id"),
  }
  remote.log.push(entry)
  // Only the selected request stalls. A concurrent save or re-enable must be able to test itself.
  if (method === remote.hold) {
    remote.hold = undefined
    await holdSandbox()
  }
  if (method === "DELETE") return new Response(null, { status: 204 })
  if (method === "notifications/initialized") return new Response(null, { status: 202 })
  if (pathname === "/redirect") return Response.redirect(`${origin}/elsewhere`, 307)
  if (pathname === "/offline") return new Response("private upstream", { status: 503 })
  const reply = (result, headers) => {
    const body = { jsonrpc: "2.0", id, result }
    return pathname === "/stream"
      ? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
          headers: { ...stream, ...headers },
        })
      : Response.json(body, { headers })
  }
  if (method === "server/discover")
    return reply({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } })
  if (method === "initialize") {
    if (pathname === "/stream") entry.issued = `mock-mcp-session-${++remote.serial}`
    return reply(
      {
        protocolVersion: pathname === "/stateless" ? "2026-07-28" : params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "docs", version: "1" },
        instructions: "Untrusted remote instructions",
      },
      entry.issued ? { "Mcp-Session-Id": entry.issued } : undefined,
    )
  }
  if (method === "tools/list") {
    if (remote.arm) {
      await remote.arm()
      remote.arm = undefined
    }
    if (pathname === "/slow") {
      await wait(10000, null, { ref: false, signal: request.signal }).catch(() => {})
      return reply({ tools: [lookup] })
    }
    const page = params?.cursor ? Number(params.cursor.replace("page-", "")) : 0
    const nextCursor = page + 1 < remote.pages.length ? `page-${page + 1}` : undefined
    return reply({ tools: remote.pages[page], nextCursor })
  }
  assert.equal(method, "tools/call")
  const { query } = params.arguments
  const text = (value) => ({ type: "text", text: value })
  switch (query) {
    case "empty-text":
      return reply({ content: [text("")] })
    case "falsy":
      return reply({ content: [], structuredContent: remote.structured })
    case "structured":
      return reply({ content: [], structuredContent: { page: 7, tags: ["api", "docs"] } })
    case "missing-text":
      return reply({ content: [{ type: "text" }] })
    case "numeric-text":
      return reply({ content: [text(42)] })
    case "binary":
      return reply({ content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] })
    case "large":
      return reply({ content: [text("界".repeat(11000))] })
    case "echo":
      return reply({ content: [text(token)] })
    case "more-input":
      return reply({ resultType: "input_required", requestState: "continue" })
    case "mismatch":
    case "error":
      return Response.json({
        jsonrpc: "2.0",
        id,
        error: { code: query === "mismatch" ? -32020 : -32603, message: "private upstream" },
      })
    case "failed":
      return reply({ isError: true, content: [text("private upstream")] })
    case "401":
    case "403":
      return new Response("private upstream", { status: Number(query) })
    case "lost":
      // The operation ran, but the response stream ended before its JSON-RPC result arrived.
      return new Response("id: accepted\n\n", { headers: stream })
    default:
      return reply({ content: [text(`Page for ${query}`)] })
  }
}

const calls = () => remote.log.filter((r) => r.method === "tools/call").map((r) => r.params)
const call = (query, name = "lookup", server = "docs") =>
  `tools.mcp_call(${JSON.stringify({ server, name, arguments: { query } })})`
const list = 'tools.mcp_list({server:"docs"})'
const toggle = ({ id, revision }, enabled) => ({ action: "toggle", id, revision, enabled })
const remove = ({ id, revision }) => ({ action: "remove", id, revision })
const methods = (requests) => requests.map((r) => r.method)

function checkProbe({ endpoint, token }) {
  const log = remote.log.splice(0)
  assert.deepEqual(methods(log), probe)
  for (const request of log) {
    assert.equal(request.url, endpoint)
    assert.equal(request.auth, token ? `Bearer ${token}` : null)
  }
}

function output(reply) {
  assert.match(reply, /Script completed/)
  return JSON.parse(reply.split("Output:\n")[1])
}

export function registerMcpTests({
  restart,
  setGit,
  admin,
  api,
  fetch,
  send,
  delivered,
  deliveries,
  rejectDelivery,
  requests,
  encryption,
  assertSealed,
  session,
  access,
}) {
  async function setup(state, bindings = {}, shim) {
    await restart(state, bindings, shim)
    remote = { log: [], serial: 0, pages: [[lookup, purge]] }
  }
  const change = (body, status) => api("mcp", body, status)
  const discover = (body, status) => api("mcp/discover", body, status)
  const server = async () => (await api("mcp")).servers[0]
  async function run(id, update, code) {
    const prompt = scriptPrompt(update, code)
    await send(id, update, id < 0 ? `@risebot ${prompt}` : prompt)
    return (await delivered(id, update)).text
  }
  async function held(method, update, code, edit) {
    remote.hold = method
    await duringScript(() => send(chat, update, scriptPrompt(update, code)), edit)
  }

  test("MCP: only authenticated, valid admin requests can reach public HTTPS endpoints", async () => {
    await setup("mcp-policy")
    await api("mcp", undefined, 401, "test-webhook")
    await api("mcp", save, 401, "test-webhook")
    await api("mcp/discover", connection, 401, "test-webhook")
    const site = "https://rise.test"
    const login = await fetch(`${site}/api/auth/token`, {
      method: "POST",
      headers: { Origin: site, "Content-Type": "application/json" },
      body: JSON.stringify({ token: "test-admin" }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get("Set-Cookie").split(";")[0]
    for (const [path, body] of [
      ["mcp", save],
      ["mcp/discover", connection],
    ]) {
      const response = await fetch(`${site}/api/agent/${path}`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: "https://other.test",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      })
      assert.equal(response.status, 403)
    }
    const oversized = await fetch(`${site}/api/agent/mcp/discover`, {
      method: "POST",
      headers: { Cookie: cookie, Origin: site, "Content-Type": "application/json" },
      body: " ".repeat(128 * 1024) + JSON.stringify(connection),
    })
    assert.equal(oversized.status, 400)
    assert.deepEqual(await api("mcp"), { encryptionAvailable: false, servers: [] })
    await change(secured, 409)
    await discover({ ...bearer, token }, 409)
    for (const invalid of [
      { id: "Docs" },
      { tools: ["lookup"] },
      { chatIds: [chat] },
      { authMode: "basic" },
      { authMode: "bearer" },
      { authMode: "bearer", token: "invalid\nkey" },
      { token },
      { endpoint: "http://mcp.example.com/mcp" },
      { endpoint: "https://127.0.0.1/mcp" },
      { endpoint: "https://[::1]/mcp" },
      { endpoint: "https://docs.internal/mcp" },
      { endpoint: "https://docs.test/mcp" },
      { endpoint: "https://user@mcp.example.com/mcp" },
      { endpoint: `${origin}:443/mcp` },
      { endpoint: `${origin}:8443/mcp` },
      { endpoint: `${origin}/docs/../mcp` },
      { endpoint: `${origin}/docs/%2e%2e/mcp` },
      { endpoint: `${origin}/mcp?query` },
      { endpoint: `${origin}/mcp#section` },
    ]) {
      await change({ ...save, ...invalid }, 400)
      await discover({ ...connection, ...invalid }, 400)
    }
    assert.equal(remote.log.length, 0)
    const draft = { ...connection, endpoint: `${origin}/mcp/` }
    assert.deepEqual((await discover(draft)).connection, draft)
    checkProbe(draft)
    await discover({ ...connection, endpoint: `${origin}/redirect` }, 502)
    assert.deepEqual(
      remote.log.map((r) => r.url),
      [`${origin}/redirect`],
    )
    assert.deepEqual((await api("mcp")).servers, [])
  })

  test("MCP: anonymous discovery follows JSON pages, reports hints and never saves or calls", async () => {
    await setup("mcp-public")
    remote.pages = [
      [
        { ...lookup, title: "Metadata", annotations: { readOnlyHint: true } },
        { ...purge, annotations: { destructiveHint: true } },
      ],
      [
        {
          name: "write",
          inputSchema,
          annotations: { readOnlyHint: false, destructiveHint: false },
        },
        { name: "other", inputSchema },
        {
          name: "misleading",
          inputSchema,
          annotations: { readOnlyHint: true, destructiveHint: "true" },
        },
        {
          name: "invalid",
          inputSchema,
          annotations: { readOnlyHint: null, destructiveHint: true },
        },
      ],
    ]
    assert.deepEqual(await discover(connection), {
      connection,
      tools: [
        { name: "lookup", description: lookup.description, hint: "read" },
        { name: "purge", description: purge.description, hint: "destructive" },
        { name: "write", description: "", hint: "write" },
        { name: "other", description: "", hint: "unknown" },
        { name: "misleading", description: "", hint: "unknown" },
        { name: "invalid", description: "", hint: "unknown" },
      ],
    })
    assert.deepEqual((await api("mcp")).servers, [])
    assert.deepEqual(methods(remote.log), [...probe, "tools/list"])
    assert.equal(remote.log.at(-1).params.cursor, "page-1")
    assert.ok(remote.log.every((r) => r.auth === null))
  })

  test("MCP: save and re-enable verify the live catalog; testing a saved server only updates its summary", async () => {
    await setup("mcp-summary", encryption)
    const draft = { ...bearer, token }
    const discovery = await discover(draft)
    assert.deepEqual(discovery.connection, bearer)
    checkProbe(draft)
    remote.pages = [null]
    await change({ ...secured, enabled: false }, 502)
    checkProbe(draft)
    assert.equal(await server(), undefined)
    remote.pages = [[]]
    const settings = await change({ ...secured, enabled: false })
    checkProbe(draft)
    const { revision, lastTest } = settings.servers[0]
    assert.ok(revision && Number.isSafeInteger(lastTest.at) && lastTest.at > 1e12)
    assert.deepEqual(settings, {
      encryptionAvailable: true,
      servers: [
        {
          ...bearer,
          enabled: false,
          revision,
          hasToken: true,
          reconnect: false,
          lastTest: { at: lastTest.at, count: 0 },
        },
      ],
    })
    const saved = { ...bearer, revision }
    remote.pages = [[lookup]]
    assert.deepEqual(await discover(saved), {
      connection: saved,
      tools: [{ name: "lookup", description: lookup.description, hint: "unknown" }],
    })
    const tested = await server()
    assert.equal(tested.lastTest.count, 1)
    assert.deepEqual(tested, { ...settings.servers[0], lastTest: tested.lastTest })
    checkProbe(draft)
    remote.pages = [null]
    await discover(saved, 502)
    assert.equal((await server()).lastTest.count, null)
    await change(toggle(tested, true), 502)
    assert.equal((await server()).enabled, false)
    remote.log.length = 0
    remote.pages = [[lookup, purge]]
    const [active] = (await change(toggle(tested, true))).servers
    checkProbe(draft)
    assert.notEqual(active.revision, revision)
    assert.equal(active.lastTest.count, 2)
    const [disabled] = (await change(toggle(active, false))).servers
    assert.notEqual(disabled.revision, active.revision)
    assert.deepEqual(disabled, { ...active, enabled: false, revision: disabled.revision })
    assert.equal(remote.log.length, 0)
  })

  test("MCP: sealed Bearer survives restart and key recovery, never follows an endpoint change", async () => {
    const state = "mcp-bearer"
    await setup(state, encryption)
    const [initial] = (await change({ ...secured, enabled: false })).servers
    checkProbe(secured)
    const kept = await change({ ...save, ...bearer, revision: initial.revision })
    checkProbe(secured)
    const { revision } = kept.servers[0]
    assert.notEqual(revision, initial.revision)
    await restart(state, encryption)
    await assertSealed(state, connection.endpoint)
    assert.deepEqual(await api("mcp"), kept)
    await change(secured, 409)
    await change(remove(initial), 409)
    await change({ ...save, revision }, 409)
    await discover({ ...bearer, revision: initial.revision }, 409)
    const moved = { ...bearer, endpoint: `${origin}/moved`, revision }
    for (const endpoint of [moved.endpoint, "https://other.example.com/mcp"]) {
      await change({ ...save, ...moved, endpoint }, 409)
      await discover({ ...moved, endpoint }, 409)
    }
    assert.equal(remote.log.length, 0)
    await restart(state, { ENCRYPTION_KEY: { type: "text", value: "cd".repeat(32) } })
    await discover({ ...bearer, revision }, 409)
    await admin(chat, "approve")
    await run(chat, 601, `return await ${call("no fallback")}`)
    assert.equal(remote.log.length, 0)
    await restart(state, encryption)
    await discover({ ...bearer, revision })
    checkProbe(secured)
    const replacement = { ...moved, token: "mock-mcp-replacement" }
    await discover(replacement)
    checkProbe(replacement)
    assert.equal((await server()).endpoint, connection.endpoint)
    const [updated] = (await change({ ...save, ...replacement })).servers
    checkProbe(replacement)
    const [cleared] = (await change({ ...save, revision: updated.revision, token: null })).servers
    checkProbe(connection)
    assert.equal(cleared.hasToken, false)
    assert.equal(cleared.authMode, "none")
    await restart(state, encryption)
    await discover({ ...connection, revision: cleared.revision })
    checkProbe(connection)
    assert.deepEqual((await change(remove(cleared))).servers, [])
    await restart(state, encryption)
    assert.deepEqual((await api("mcp")).servers, [])
  })

  test("MCP: a late save cannot replace a newer revision, and only eight servers fit", async () => {
    await setup("mcp-concurrent")
    const [first] = (await change(save)).servers
    const edit = { ...save, revision: first.revision }
    remote.hold = "tools/list"
    let late
    let current
    await duringScript(
      () => {
        late = fetch("https://rise.test/api/agent/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer test-admin", "Content-Type": "application/json" },
          body: JSON.stringify({ ...edit, endpoint: `${origin}/late` }),
        })
      },
      async () => {
        current = await change({ ...edit, endpoint: `${origin}/current` })
      },
    )
    assert.equal((await late).status, 409)
    assert.deepEqual(await api("mcp"), current)
    for (let i = 1; i < 8; i++)
      await change({ ...save, id: `docs${i}`, endpoint: `${origin}/${i}` })
    await change({ ...save, id: "extra", endpoint: `${origin}/extra` }, 409)
    assert.equal((await api("mcp")).servers.length, 8)
    assert.deepEqual(calls(), [])
  })

  test("MCP: rejects malformed catalogs, oversized messages and excessive round trips", async () => {
    await setup("mcp-limits")
    await discover({ ...connection, endpoint: `${origin}/offline` }, 502)
    for (const tools of [
      [{ name: "private upstream" }],
      [{ ...lookup, name: "bad name" }],
      [{ ...lookup, description: { unexpected: true } }],
      [{ ...lookup, description: 12 }],
      [lookup, lookup],
      [{ ...lookup, description: "x".repeat(256 * 1024) }],
    ]) {
      remote.pages = [tools]
      await discover(connection, 502)
    }
    remote.log.length = 0
    remote.pages = Array.from({ length: 8 }, (_, i) => [{ ...lookup, name: `page${i}` }])
    await discover(connection, 502)
    assert.equal(remote.log.length, 8)
    remote.pages = [catalog]
    assert.equal((await discover(connection)).tools.length, 256)
    remote.pages.push([lookup])
    await discover(connection, 502)
    assert.equal(await server(), undefined)
  })

  test("MCP: reserve one request to dispatch after listing a paginated catalog", async () => {
    await setup("mcp-pages")
    await admin(chat, "approve")
    remote.pages = [
      [lookup],
      ...Array.from({ length: 4 }, (_, i) => [{ ...lookup, name: `extra${i}` }]),
    ]
    const [saved] = (await change(save)).servers
    remote.log.length = 0
    assert.match(await run(chat, 686, `return await ${call("valid")}`), /Page for valid/)
    assert.equal(remote.log.length, 8)
    remote.pages.push([purge])
    assert.equal((await discover({ ...connection, revision: saved.revision }, 502)).error, "limit")
    await change({ ...save, revision: saved.revision }, 502)
    const result = await run(chat, 687, `return await ${call("no room")}`)
    assert.match(result, /catalog.*limit/i)
    assert.doesNotMatch(result, /unknown/i)
    assert.equal(calls().length, 1)
  })

  test("MCP: successful empty text is not an unknown outcome", async () => {
    await setup("mcp-empty-text")
    await admin(chat, "approve")
    await change(save)
    const result = await run(chat, 679, `return {value:await ${call("empty-text")}}`)
    assert.deepEqual(output(result), { value: "" })
    assert.equal(calls().length, 1)
  })

  test("MCP: retain falsy JSON values from stateless tools", async () => {
    await setup("mcp-falsy")
    await admin(chat, "approve")
    await change({ ...save, endpoint: `${origin}/stateless` })
    for (const [i, value] of [false, 0, null, ""].entries()) {
      remote.structured = value
      const result = await run(chat, 680 + i, `return {value:JSON.parse(await ${call("falsy")})}`)
      assert.deepEqual(output(result), { value })
    }
  })

  test("MCP: the last dispatch check cannot outlive its script deadline", async () => {
    await setup("mcp-deadline", {}, "mcp-clock")
    await admin(chat, "approve")
    await change(save)
    const stub = await access()
    remote.arm = () => stub.blockDispatch()
    const reply = await run(
      chat,
      688,
      `// @options: {"timeout_ms":400}\nreturn await ${call("late", "purge")}`,
    )
    assert.match(reply, /Script failed|timeout|timed out/i)
    assert.ok(await stub.released())
    assert.deepEqual(calls(), [])
    assert.match(await run(chat, 689, `return await ${call("next")}`), /Page for next/)
    assert.equal(calls().length, 1)
  })

  test("MCP: a stalled list times out without saving the server", { timeout: 15000 }, async () => {
    await setup("mcp-timeout")
    await change({ ...save, endpoint: `${origin}/slow` }, 502)
    assert.deepEqual(methods(remote.log), probe)
    assert.equal(await server(), undefined)
  })

  test("MCP: public servers follow approval, pause and revoke without changing settings or old jobs", async () => {
    const state = "mcp-access"
    await setup(state)
    await admin(chat, "approve")
    const previous = await (await access()).modelForChat(chat)
    const saved = await change(save)
    checkProbe(connection)
    const inspect = `try { await ${call("forbidden")} } catch {}
      return ALL_TOOLS.map(t=>t.name).filter(name=>name.startsWith("mcp_"))`
    await (await session(chat)).accept(
      {
        updateId: 602,
        target: { chatId: chat, messageId: 602 },
        text: scriptPrompt(602, inspect),
        model: previous,
      },
      "message",
    )
    assert.deepEqual(output((await delivered(chat, 602)).text), [])
    assert.equal(remote.log.length, 0)
    for (const [i, action] of ["pause", "revoke"].entries()) {
      await admin(chat, action)
      const update = 603 + 2 * i
      await send(chat, update, scriptPrompt(update, `return await ${call("blocked")}`))
      assert.equal(await (await access()).modelForChat(chat), null)
      await admin(chat, action === "pause" ? "resume" : "approve")
      assert.match(await run(chat, update + 1, `return await ${call("active")}`), /Page for active/)
      assert.deepEqual(await api("mcp"), saved)
    }
    assert.deepEqual(
      calls().map((r) => r.arguments.query),
      ["active", "active"],
    )
    assert.ok(remote.log.every((r) => r.auth === null))
    remote.log.length = 0
    const disabled = await change(toggle(saved.servers[0], false))
    await restart(state, {})
    assert.deepEqual(await api("mcp"), disabled)
    assert.deepEqual(await (await admin()).json(), [{ id: chat, paused: false }])
    assert.deepEqual(output(await run(chat, 607, inspect)), [])
    assert.equal(remote.log.length, 0)
    const [active] = (await change(toggle(disabled.servers[0], true))).servers
    checkProbe(connection)
    await change(remove(active))
    await restart(state, {})
    assert.deepEqual((await api("mcp")).servers, [])
    assert.deepEqual(output(await run(chat, 608, inspect)), [])
    assert.equal(remote.log.length, 0)
  })

  test("Git settings: clone cancellation preserves a lost MCP write warning across delivery retry", async () => {
    await setup("git-mcp-lost", encryption, "workspace-seed")
    serve()
    await admin(chat, "approve")
    await change(save)
    const url = "https://github.com/rise-fixtures/demo"
    const prompt = scriptPrompt(
      6353,
      `return await Promise.all([tools.git_clone({url:"${url}"}), ${call("lost", "purge")}])`,
      ` clone ${url}`,
    )
    remote.hold = "tools/call"
    await duringScript(
      () => send(chat, 6353, prompt),
      async () => {
        const queue = await session(chat)
        for (let i = 0; i < 100 && !(await queue.gitState()).phase; i++) await wait(10)
        assert.equal((await queue.gitState()).phase, "reserved")
        await setGit(false)
        rejectDelivery()
      },
    )
    const reply = (await delivered(chat, 6353)).text
    assert.match(reply, /Git 設定已變更.*取消/)
    assert.match(reply, /MCP.*無法確認操作結果.*勿直接重試/)
    await send(chat, 6353, prompt)
    assert.match(await run(chat, 6354, 'return "next"'), /next/)
    assert.deepEqual(
      calls().map((c) => c.arguments.query),
      ["lost"],
    )
    assert.deepEqual(traffic, [])
  })

  test("Git settings: an in-flight and a subsequent MCP call survive disabling Git", async () => {
    await setup("mcp-git-disabled", encryption)
    await admin(chat, "approve")
    await change(save)
    await held("tools/call", 6351, `return await ${call("during")}`, () => setGit(false))
    assert.match((await delivered(chat, 6351)).text, /Page for during/)
    assert.match(await run(chat, 6352, `return await ${call("after")}`), /Page for after/)
  })

  test("Git: changing an MCP dependency invalidates the pending clone, not the next message", async () => {
    const id = 8133
    await setup("git-mcp", encryption)
    await admin(id, "approve")
    const [active] = (await change(save)).servers
    const prompt = clonePrompt(1, `await ${list};`)
    await duringTransfer(
      () => send(id, 1, prompt),
      () => change(toggle(active, false)),
    )
    assert.equal(
      output(await run(id, 2, 'return JSON.parse(await tools.ls({path:"/workspace"})).count')),
      0,
    )
    assert.equal(traffic.length, 1)
    assert.ok(!deliveries.some((d) => d.chat_id === id && d.reply_parameters.message_id === 1))
    await change(toggle(await server(), true))
    assert.match(await run(id, 3, `return await ${call("after")}`), /Page for after/)
  })

  test("MCP: a group and a private chat share tools but not SSE sessions, results or files", async () => {
    await setup("mcp-chats", encryption)
    remote.pages = [[lookup], [purge]]
    const endpoint = `${origin}/stream`
    const [active] = (await change({ ...secured, endpoint })).servers
    assert.equal(active.lastTest.count, 2)
    assert.deepEqual(methods(remote.log), [...probe, "tools/list", "DELETE"])
    remote.log.length = 0
    await send(chat, 609, scriptPrompt(609, `return await ${call("not approved")}`))
    for (const id of [chat, group]) {
      await admin(id, "approve")
      const model = await (await access()).modelForChat(id)
      assert.deepEqual(model.mcp, [{ id: active.id, revision: active.revision }])
    }
    const offset = requests.length
    const script = (query) => `const toolsHere = JSON.parse(await ${list})
      const answer = await ${call(query, "purge")}
      await tools.write({path:"/workspace/mcp",content:answer})
      return [ALL_TOOLS.map(t=>t.name).sort(),toolsHere,answer]`
    const replies = await Promise.all([
      run(chat, 610, script("private-page")),
      run(group, 611, script("group-page")),
    ])
    for (const [i, query] of ["private-page", "group-page"].entries()) {
      const [names, tools, result] = output(replies[i])
      assert.deepEqual(names, [
        "edit",
        "find",
        "git_branch",
        "git_clone",
        "git_diff",
        "git_log",
        "git_status",
        "grep",
        "ls",
        "mcp_call",
        "mcp_list",
        "read",
        "write",
      ])
      assert.deepEqual(tools, [lookup, purge])
      assert.equal(result, `Page for ${query}`)
    }
    assert.equal(requests.length - offset, 4)
    for (const request of requests.slice(offset)) {
      assert.deepEqual(
        request.tools.map((t) => t.function.name),
        ["codemode"],
      )
      const user = request.messages.find((m) => m.role === "user")
      const payload = JSON.stringify(request)
      assert.doesNotMatch(payload, /mcp\.example\.com|Untrusted remote instructions/)
      assert.doesNotMatch(payload, user.content === "workspace 610" ? /group-page/ : /private-page/)
    }
    assert.ok(remote.log.every((r) => r.auth === `Bearer ${token}` && r.url === endpoint))
    const starts = remote.log.filter((r) => r.method === "initialize")
    assert.equal(starts.length, 4)
    assert.ok(
      remote.log.every(
        (r) => r.method === "initialize" || starts.some((s) => s.issued === r.session),
      ),
    )
    for (const start of starts) {
      assert.equal(start.session, null)
      const steps = remote.log.filter((r) => r.session === start.issued)
      assert.deepEqual(methods(steps), [
        "notifications/initialized",
        "tools/list",
        "tools/list",
        ...(steps.some((r) => r.method === "tools/call") ? ["tools/call"] : []),
        "DELETE",
      ])
      assert.equal(steps[2].params.cursor, "page-1")
    }
    assert.deepEqual(
      calls()
        .map((r) => [r.name, r.arguments.query])
        .sort(),
      [
        ["purge", "group-page"],
        ["purge", "private-page"],
      ],
    )
    const read = 'return await tools.read({path:"/workspace/mcp"})'
    assert.match(await run(chat, 612, read), /Page for private-page/)
    assert.match(await run(group, 613, read), /Page for group-page/)
  })

  test("MCP: Codemode validates server parameters and uses live schemas, not the test count", async () => {
    await setup("mcp-tools")
    await admin(chat, "approve")
    const settings = await change(save)
    checkProbe(connection)
    const invalid = `const rejected = []
      for (const attempt of [
        () => tools.mcp_list({server:"docs", endpoint:"https://other.test"}),
        () => tools.mcp_call({server:"docs",name:"lookup",headers:{x:"bad"}}),
        () => ${call("bad", "lookup", "other")}
      ]) { try { await attempt() } catch { rejected.push(true) } }
      return rejected.length`
    assert.equal(output(await run(chat, 614, invalid)), 3)
    assert.equal(remote.log.length, 0)
    const added = { name: "added", description: "New tool", inputSchema }
    remote.pages = [[added]]
    const reply = await run(
      chat,
      615,
      `return [JSON.parse(await ${list}), JSON.parse(await ${call("structured", added.name)})]`,
    )
    assert.deepEqual(output(reply), [[added], { page: 7, tags: ["api", "docs"] }])
    assert.match(await run(chat, 616, `return await ${call("removed")}`), /Script failed/)
    assert.deepEqual(calls(), [{ name: "added", arguments: { query: "structured" } }])
    assert.deepEqual(await api("mcp"), settings)
  })

  test("MCP: malformed text, binary, oversized output, credentials and upstream errors never reach the model", async () => {
    await setup("mcp-output", encryption)
    await admin(chat, "approve")
    await change(secured)
    const offset = requests.length
    const failures = [
      "binary",
      "missing-text",
      "numeric-text",
      "large",
      "echo",
      "error",
      "failed",
      "401",
      "403",
    ]
    for (const [i, query] of failures.entries()) {
      assert.match(await run(chat, 618 + i, `return await ${call(query)}`), /Script failed/)
    }
    remote.pages = [catalog]
    assert.match(await run(chat, 627, `return await ${list}`), /Script failed.*32 KiB/s)
    remote.pages.push([lookup])
    assert.match(await run(chat, 628, `return await ${call("too many")}`), /Script failed/)
    assert.deepEqual(
      calls().map((r) => r.arguments.query),
      failures,
    )
    assert.doesNotMatch(
      JSON.stringify(requests.slice(offset)),
      /private upstream|mock-mcp-|aW1hZ2U=|wide catalog|界{10}/,
    )
  })

  test("MCP: reset, pause and revoke stop a request before the next HTTP step", async () => {
    await setup("mcp-cancel")
    await admin(chat, "approve")
    const saved = await change(save)
    checkProbe(connection)
    for (const [i, action] of ["reset", "pause", "revoke"].entries()) {
      const update = 630 + i * 3
      await held("initialize", update, `return await ${call("stale")}`, async () => {
        if (action === "reset") assert.match(await send(chat, update + 1, "/reset"), /歸零/)
        else {
          await admin(chat, action)
          await admin(chat, action === "pause" ? "resume" : "approve")
        }
      })
      // A new turn drains the old job even when its reply must be discarded.
      assert.match(await run(chat, update + 2, `return await ${call("fresh")}`), /Page for fresh/)
      assert.deepEqual(methods(remote.log.splice(0)), ["initialize", ...probe, "tools/call"])
      assert.ok(
        !deliveries.some((r) => r.chat_id === chat && r.reply_parameters.message_id === update),
      )
    }
    assert.deepEqual(await api("mcp"), saved)
  })

  test("MCP: disable/re-enable, token replacement and recreation invalidate only old authority", async () => {
    await setup("mcp-revision", encryption)
    await admin(chat, "approve")
    let [current] = (await change(secured)).servers
    checkProbe(secured)
    await held("tools/list", 640, `return await ${call("stale")}`, async () => {
      const [disabled] = (await change(toggle(current, false))).servers
      const [enabled] = (await change(toggle(disabled, true))).servers
      assert.notEqual(enabled.revision, current.revision)
      current = enabled
    })
    assert.match(await run(chat, 641, `return await ${call("fresh")}`), /Page for fresh/)
    assert.deepEqual(
      calls().map((r) => r.arguments.query),
      ["fresh"],
    )
    const offset = requests.length
    const before = deliveries.length
    const replacement = { ...secured, token: "mock-mcp-rotated" }
    for (const [i, edit] of ["rotate", "recreate"].entries()) {
      remote.log.length = 0
      await held("tools/call", 642 + i * 2, `return await ${call("obsolete")}`, async () => {
        const { revision } = current
        if (edit === "recreate") await change(remove(current))
        const [next] = (await change(edit === "rotate" ? { ...replacement, revision } : secured))
          .servers
        assert.notEqual(next.revision, revision)
        current = next
      })
      assert.match(await run(chat, 643 + i * 2, `return await ${call("fresh")}`), /Page for fresh/)
      const attempted = remote.log.filter((r) => r.method === "tools/call")
      assert.deepEqual(
        attempted.map((r) => r.params.arguments.query),
        ["obsolete", "fresh"],
      )
      assert.notEqual(attempted[0].auth, attempted[1].auth)
    }
    assert.doesNotMatch(
      JSON.stringify([requests.slice(offset), deliveries.slice(before)]),
      /Page for obsolete/,
    )
  })

  test("MCP: withdrawing the queued model prevents a pending tool operation", async () => {
    await setup("mcp-model", encryption)
    await admin(chat, "approve")
    await change(secured)
    const policy = async (body) => {
      const res = await fetch("https://rise.test/api/agent", {
        method: body ? "PUT" : "GET",
        headers: { Authorization: "Bearer test-admin", "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    const { current, thinkingLevel, allowed } = await policy()
    await api("providers", { action: "setKey", id: "openai", key: "mock-openai" })
    const other = { provider: "openai", modelId: "gpt-5.4-mini" }
    await held("tools/list", 646, `return await ${call("obsolete")}`, async () => {
      await policy({ current: other, allowed: [other], thinkingLevel: "off" })
    })
    await send(chat, 647, "provider changed")
    assert.equal((await delivered(chat, 647)).text, "OpenAI reply")
    assert.deepEqual(calls(), [])
    await policy({ current, thinkingLevel, allowed })
    assert.match(await run(chat, 648, `return await ${call("normal")}`), /Page for normal/)
  })

  test("MCP: unrelated edits preserve active calls, queued text and workspace but grant no new server", async () => {
    await setup("mcp-unrelated")
    await admin(chat, "approve")
    const [docs] = (await change(save)).servers
    const other = { ...save, id: "other", endpoint: `${origin}/other` }
    const settings = await change(other)
    const late = { ...save, id: "late", endpoint: `${origin}/late` }
    const queued = `await tools.write({path:"/workspace/page",content:"queued"})
      try { await ${call("stale", "lookup", late.id)} } catch {}
      return await tools.read({path:"/workspace/page"})`
    await held("tools/list", 650, `return await ${call("original")}`, async () => {
      await send(chat, 651, "unrelated text")
      await send(chat, 652, scriptPrompt(652, queued))
      await change(remove(settings.servers.find((s) => s.id === other.id)))
      await change(late)
      await discover({ ...connection, revision: docs.revision })
    })
    assert.match((await delivered(chat, 650)).text, /Page for original/)
    assert.equal((await delivered(chat, 651)).text, "Pi says unrelated text")
    assert.match((await delivered(chat, 652)).text, /Output:\s*queued$/)
    assert.match(
      await run(chat, 653, `return await ${call("new", "lookup", late.id)}`),
      /Page for new/,
    )
    assert.deepEqual(
      calls().map((r) => r.arguments.query),
      ["original", "new"],
    )
  })

  test("MCP: stateless header mismatch and input requests cannot resend tools/call", async () => {
    await setup("mcp-stateless")
    await admin(chat, "approve")
    await change({ ...save, endpoint: `${origin}/stateless` })
    // On -32020 Pi normally reloads the catalog and sends a new JSON-RPC request.
    assert.match(
      await run(chat, 654, `return await ${call("mismatch", "purge")}`),
      /outcome unknown/i,
    )
    assert.match(
      await run(chat, 655, `return await ${call("more-input", "purge")}`),
      /outcome unknown/i,
    )
    assert.deepEqual(
      calls().map((r) => r.arguments.query),
      ["mismatch", "more-input"],
    )
  })

  test("MCP: duplicate Telegram, delivery retry and lost responses never replay a side effect", async () => {
    const state = "mcp-retry"
    await setup(state, encryption, "workspace-seed")
    await admin(chat, "approve")
    await change(secured)
    const offset = requests.length
    const before = deliveries.length
    const prompt = scriptPrompt(660, `return await ${call("once", "purge")}`)
    rejectDelivery()
    await Promise.all([send(chat, 660, prompt), send(chat, 660, prompt)])
    assert.match((await delivered(chat, 660)).text, /Page for once/)
    assert.equal(requests.length - offset, 2)
    const lost = scriptPrompt(661, `return await ${call("lost", "purge")}`)
    await send(chat, 661, lost)
    assert.match((await delivered(chat, 661)).text, /outcome unknown.*do not repeat/is)
    // Observing sendMessage can precede the alarm's durable acknowledgement.
    const queue = await session(chat)
    for (let i = 0; i < 100 && !(await queue.drained()); i++) await wait(10)
    assert.ok(await queue.drained())
    await restart(state, encryption)
    await assertSealed(state, connection.endpoint)
    await send(chat, 660, prompt)
    await send(chat, 661, lost)
    assert.match(await run(chat, 662, `return await ${call("next")}`), /Page for next/)
    assert.deepEqual(
      calls().map((r) => r.arguments.query),
      ["once", "lost", "next"],
    )
    assert.deepEqual(
      deliveries
        .slice(before)
        .filter((r) => r.chat_id === chat)
        .map((r) => r.reply_parameters.message_id),
      [660, 661, 662],
    )
  })
}
