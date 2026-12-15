import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { zstdDecompressSync } from "node:zlib"
import { Miniflare } from "miniflare"
import { authorize, checkCodex, login } from "./codex.mjs"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const directory = await mkdtemp(join(tmpdir(), "rise-test-"))
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"))
const requests = []
const deliveries = []
const external = []
let worker
let rejectNextDelivery = false
let slowRequest

function manifest(contents) {
  return { mainModule: "index.js", modules: { "index.js": { type: "esm", contents } } }
}

// Exercise Pi's real OAuth client and stream parsers against simulated services.
async function outbound(request) {
  if (new URL(request.url).origin === "https://auth.openai.com") return authorize(request)
  const body =
    request.headers.get("content-encoding") === "zstd"
      ? JSON.parse(zstdDecompressSync(await request.arrayBuffer()).toString("utf8"))
      : await request.json()
  if (request.url === "https://api.telegram.org/botfixture/sendMessage") {
    if (rejectNextDelivery) {
      rejectNextDelivery = false
      return Response.json({ ok: false }, { status: 503 })
    }
    deliveries.push(body)
    return Response.json({ ok: true })
  }
  const { hostname, pathname } = new URL(request.url)
  if (
    hostname === "api.openai.com" ||
    hostname === "api.anthropic.com" ||
    hostname === "chatgpt.com"
  ) {
    external.push(body)
    const events = []
    if (hostname !== "api.anthropic.com") {
      if (hostname === "chatgpt.com") checkCodex(request)
      else {
        assert.equal(pathname, "/v1/responses")
        assert.equal(request.headers.get("Authorization"), "Bearer mock-openai")
      }
      const item = { id: "msg_1", type: "message", role: "assistant", content: [] }
      events.push(
        { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
        { type: "response.output_item.added", output_index: 0, item },
        {
          type: "response.output_text.delta",
          output_index: 0,
          content_index: 0,
          delta: "OpenAI reply",
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            ...item,
            content: [{ type: "output_text", text: "OpenAI reply", annotations: [] }],
          },
        },
        {
          type: "response.completed",
          response: { id: "resp_1", status: "completed", model: body.model },
        },
      )
    } else {
      assert.equal(pathname, "/v1/messages")
      assert.equal(request.headers.get("x-api-key"), "mock-anthropic")
      events.push(
        {
          type: "message_start",
          message: {
            id: "msg_a",
            model: body.model,
            role: "assistant",
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Anthropic reply" },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      )
    }
    return new Response(
      events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      {
        headers: { "Content-Type": "text/event-stream" },
      },
    )
  }
  assert.equal(request.url, "https://inference.test/")
  requests.push(body)
  const last = body.messages.at(-1).content
  if (last === "slow") {
    slowRequest.started.resolve()
    await slowRequest.resume.promise
  }
  if (last === "failure") return new Response("private failure details", { status: 400 })
  const chunk = (delta, finish_reason = null) => {
    const event = { choices: [{ index: 0, delta, finish_reason }] }
    return `data: ${JSON.stringify(event)}\n\n`
  }
  return new Response(
    chunk({ role: "assistant", content: "Pi says " }) +
      chunk({ content: last }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n",
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  )
}

async function start(secrets = {}) {
  const dev = { outboundService: { type: "fetcher", handler: outbound } }
  const compatibilityDate = config.compatibility_date
  const env = {
    ...secrets,
    BOT_TOKEN: { type: "text", value: "fixture" },
    ADMIN_TOKEN: { type: "text", value: "test-admin" },
    WEBHOOK_SECRET: { type: "text", value: "test-webhook" },
    [config.ai.binding]: { type: "worker", worker: "inference" },
  }
  for (const binding of config.durable_objects.bindings) {
    env[binding.name] = {
      type: "durable-object",
      worker: config.name,
      exportName: binding.class_name,
    }
  }
  worker = new Miniflare({
    resourcePersistencePath: join(directory, "state"),
    workers: [
      {
        dev,
        config: {
          name: config.name,
          compatibilityDate,
          compatibilityFlags: config.compatibility_flags,
          env,
          exports: config.exports,
          manifest: manifest(await readFile(join(directory, "index.js"), "utf8")),
        },
      },
      {
        dev,
        config: {
          name: "inference",
          compatibilityDate,
          compatibilityFlags: config.compatibility_flags,
          manifest: manifest(`
          import { WorkerEntrypoint } from "cloudflare:workers"
          export default class extends WorkerEntrypoint {
            run(model, input) {
              return fetch("https://inference.test", { method: "POST", body: JSON.stringify({model, ...input}) })
            }
          }`),
        },
      },
    ],
  })
  await worker.ready
}

before(async () => {
  execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", directory], {
    cwd: root,
    env: { ...process.env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
  })
  await start()
})
after(async () => {
  await worker?.dispose()
  await rm(directory, { recursive: true, force: true })
})

async function admin(id, action, token = "test-admin") {
  return worker.dispatchFetch("https://rise.test/api/chats", {
    method: action ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: action && JSON.stringify({ id, action }),
  })
}

function modelSettings(model, token = "test-admin") {
  return worker.dispatchFetch("https://rise.test/api/agent", {
    method: model ? "PUT" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: model && JSON.stringify(model),
  })
}

async function send(id, update, text, extra = {}) {
  const response = await worker.dispatchFetch("https://rise.test/telegram/RiseBot", {
    method: "POST",
    headers: {
      "X-Telegram-Bot-Api-Secret-Token": "test-webhook",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      update_id: update,
      message: {
        message_id: update,
        chat: { id, type: id > 0 ? "private" : "supergroup" },
        from: { id: 99, is_bot: false },
        text,
        ...extra,
      },
    }),
  })
  assert.equal(response.status, 200)
  const body = await response.text()
  if (!body) return null
  const reply = JSON.parse(body)
  assert.equal(reply.chat_id, id)
  assert.equal(reply.method, "sendMessage")
  assert.equal(reply.reply_parameters.message_id, update)
  return reply.text
}

async function delivered(id, messageId) {
  for (let i = 0; i < 250; i++) {
    const result = deliveries.find(
      (item) => item.chat_id === id && item.reply_parameters.message_id === messageId,
    )
    if (result) return result
    await wait(20)
  }
  assert.fail(`Missing reply to ${messageId} in chat ${id}`)
}

test("separates webhook and admin authorization", async () => {
  assert.match(await readFile(join(root, "apps/web/dist/index.html"), "utf8"), /聊天室管理/)
  assert.equal((await admin(1, "approve", "test-webhook")).status, 401)
  assert.equal(
    (await worker.dispatchFetch("https://rise.test/telegram/RiseBot", { method: "POST" })).status,
    403,
  )
  assert.equal((await admin(0, "approve")).status, 400)
  assert.equal((await admin(1, "other")).status, 400)
  assert.deepEqual(await (await admin()).json(), [])
  assert.equal(await send(1, 1, "/id"), "chat_id=1\nuser_id=99")
  assert.match(await send(1, 2, "/start"), /Rise/)
  assert.equal(await send(1, 3, "hello"), null)
})

test("pause, resume and revoke gate access to Pi", async () => {
  const id = 123
  let update = 0
  for (const action of ["approve", "pause", "resume", "revoke"]) {
    const result = await admin(id, action)
    assert.deepEqual(
      await result.json(),
      action === "revoke" ? [] : [{ id, paused: action === "pause" }],
    )
    const enabled = action === "approve" || action === "resume"
    assert.equal(Boolean(await send(id, ++update, "/stats")), enabled)
    if (!enabled) assert.equal(await send(id, ++update, "blocked"), null)
  }
})

test("groups require the correct mention, command or reply and preserve the topic", async () => {
  const id = -1001234567890
  await admin(id, "approve")
  assert.equal(await send(id, 10, "hello"), null)
  assert.equal(await send(id, 11, "@risebot2 hello"), null)
  assert.equal(await send(id, 12, "/id@AnotherBot @risebot"), null)
  assert.equal(await send(id, 13, "@RiseBot hello", { from: { id: 1, is_bot: true } }), null)
  assert.equal(
    await send(id, 14, "@RISEBOT hello", { is_topic_message: true, message_thread_id: 9 }),
    null,
  )
  const reply = await delivered(id, 14)
  assert.equal(reply.text, "Pi says hello")
  assert.equal(reply.message_thread_id, 9)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].model, "@cf/google/gemma-4-26b-a4b-it")
  assert.equal(requests[0].stream, true)
  assert.equal(await send(id, 15, "/stats@RiseBot"), "目前共 1 則訊息。")
  await send(id, 16, "yes", { reply_to_message: { from: { is_bot: true, username: "risebot" } } })
  assert.equal((await delivered(id, 16)).text, "Pi says yes")
})

test("Pi history survives a restart, is isolated per chat and resets without replaying updates", async () => {
  await admin(77, "approve")
  await admin(88, "approve")
  await Promise.all([send(77, 21, "first"), send(77, 21, "first")])
  assert.equal((await delivered(77, 21)).text, "Pi says first")
  await send(88, 22, "other")
  await delivered(88, 22)
  assert.deepEqual(
    requests
      .at(-1)
      .messages.filter((m) => m.role === "user")
      .map((m) => m.content),
    ["other"],
  )
  await worker.dispose()
  await start()
  await send(77, 21, "first")
  await send(77, 23, "second")
  await delivered(77, 23)
  const messages = () =>
    requests
      .at(-1)
      .messages.filter((m) => m.role !== "system")
      .map((m) => m.content)
  assert.deepEqual(messages(), ["first", "Pi says first", "second"])
  assert.equal(deliveries.filter((item) => item.chat_id === 77).length, 2)
  assert.match(await send(77, 24, "/reset"), /歸零/)
  await send(77, 25, "fresh")
  await delivered(77, 25)
  assert.deepEqual(messages(), ["fresh"])
  assert.equal(await send(77, 26, "/stats"), "目前共 1 則訊息。")
  assert.equal(await send(88, 27, "/stats"), "目前共 1 則訊息。")
})

test("reset drops in-flight and queued replies before starting a new context", {
  timeout: 10000,
}, async () => {
  const id = 89
  await admin(id, "approve")
  slowRequest = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
  const offset = requests.length
  try {
    assert.equal(await send(id, 31, "slow"), null)
    await slowRequest.started.promise
    assert.equal(await send(id, 32, "queued"), null)
    assert.match(await send(id, 33, "/reset"), /歸零/)
    assert.equal(await send(id, 34, "new"), null)
  } finally {
    slowRequest.resume.resolve()
  }
  assert.equal((await delivered(id, 34)).text, "Pi says new")
  assert.deepEqual(
    requests.slice(offset).map((r) => r.messages.at(-1).content),
    ["slow", "new"],
  )
  assert.equal(requests.at(-1).messages.filter((m) => m.role === "user").length, 1)
  assert.equal(deliveries.filter((item) => item.chat_id === id).length, 1)
})

test("retries Telegram delivery without running Pi twice or skipping the next message", async () => {
  const id = 90
  await admin(id, "approve")
  const offset = requests.length
  rejectNextDelivery = true
  await send(id, 40, "retry")
  assert.equal((await delivered(id, 40)).text, "Pi says retry")
  await send(id, 41, "next")
  assert.equal((await delivered(id, 41)).text, "Pi says next")
  assert.deepEqual(
    requests.slice(offset).map((r) => r.messages.at(-1).content),
    ["retry", "next"],
  )
})

test("a failed model request does not expose provider errors", async () => {
  await admin(95, "approve")
  await send(95, 30, "failure")
  assert.equal((await delivered(95, 30)).text, "目前無法取得回覆，請稍後再試。")
})

const gemma = { provider: "cloudflare-workers-ai", modelId: "@cf/google/gemma-4-26b-a4b-it" }
const glm = { provider: gemma.provider, modelId: "@cf/zai-org/glm-4.7-flash" }
const openai = { provider: "openai", modelId: "gpt-5.4-mini" }
const anthropic = { provider: "anthropic", modelId: "claude-haiku-4-5" }

test("agent settings require admin auth and a configured, matching provider and model", async () => {
  assert.equal((await modelSettings(undefined, "test-webhook")).status, 401)
  assert.equal((await modelSettings(glm, "test-webhook")).status, 401)
  const response = await modelSettings()
  assert.equal(response.headers.get("cache-control"), "no-store")
  const settings = await response.json()
  assert.deepEqual(settings.current, gemma)
  assert.equal(settings.providers.find((p) => p.id === "openai").missingSecret, "OPENAI_API_KEY")
  for (const invalid of [
    {},
    { ...glm, modelId: "gpt-5.4-mini" },
    { ...glm, provider: "invalid" },
    { ...glm, modelId: "__proto__" },
  ]) {
    assert.equal((await modelSettings(invalid)).status, 400)
  }
  assert.equal((await modelSettings(openai)).status, 409)
  assert.equal((await modelSettings(anthropic)).status, 409)
  assert.deepEqual((await (await modelSettings()).json()).current, gemma)
})

test("switches a warm Pi conversation without losing history and persists the choice globally", async () => {
  await admin(98, "approve")
  await send(98, 51, "context one")
  await delivered(98, 51)
  assert.deepEqual((await (await modelSettings(glm)).json()).current, glm)
  await send(98, 52, "context two")
  assert.equal((await delivered(98, 52)).text, "Pi says context two")
  assert.equal(requests.at(-1).model, glm.modelId)
  assert.deepEqual(
    requests
      .at(-1)
      .messages.filter((m) => m.role === "user")
      .map((m) => m.content),
    ["context one", "context two"],
  )
  await worker.dispose()
  await start()
  assert.deepEqual((await (await modelSettings()).json()).current, glm)
  await admin(97, "approve")
  await send(97, 53, "another chat")
  await delivered(97, 53)
  assert.equal(requests.at(-1).model, glm.modelId)
  await modelSettings(gemma)
})

test("a queued message keeps its model when the admin changes the default", {
  timeout: 10000,
}, async () => {
  const id = 96
  await admin(id, "approve")
  slowRequest = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
  const offset = requests.length
  try {
    await send(id, 61, "slow")
    await slowRequest.started.promise
    await send(id, 62, "queued")
    assert.equal((await modelSettings(glm)).status, 200)
    await send(id, 63, "after change")
  } finally {
    slowRequest.resume.resolve()
    await modelSettings(gemma)
  }
  await delivered(id, 63)
  assert.deepEqual(
    requests.slice(offset).map((r) => r.model),
    [gemma.modelId, gemma.modelId, glm.modelId],
  )
})

test("external providers receive only their own credential and new context", async () => {
  await admin(99, "approve")
  await send(99, 53, "before switch")
  await delivered(99, 53)
  await worker.dispose()
  await start({
    OPENAI_API_KEY: { type: "text", value: "mock-openai" },
    ANTHROPIC_API_KEY: { type: "text", value: "mock-anthropic" },
  })
  for (const [model, update, answer] of [
    [openai, 54, "OpenAI reply"],
    [anthropic, 55, "Anthropic reply"],
  ]) {
    const response = await modelSettings(model)
    assert.equal(response.status, 200)
    assert.doesNotMatch(await response.text(), /mock-openai|mock-anthropic/)
    await send(99, update, `private ${model.provider}`)
    assert.equal((await delivered(99, update)).text, answer)
    const payload = external.at(-1)
    assert.equal(payload.model, model.modelId)
    assert.doesNotMatch(
      JSON.stringify(payload),
      /before switch|OpenAI reply|mock-openai|mock-anthropic/,
    )
    if (model === anthropic) assert.doesNotMatch(JSON.stringify(payload), /private openai/)
  }
  await modelSettings(gemma)
  await send(99, 56, "back")
  assert.equal((await delivered(99, 56)).text, "Pi says back")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /private anthropic|private openai/)
})

const codex = { provider: "openai-codex", modelId: "gpt-6.3-astra" }
const encryption = { CODEX_ENCRYPTION_KEY: { type: "text", value: "ab".repeat(32) } }

async function connection(method = "GET", token = "test-admin") {
  const response = await worker.dispatchFetch("https://rise.test/api/agent/codex", {
    method,
    headers: { Authorization: `Bearer ${token}` },
  })
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  const body = await response.text()
  assert.doesNotMatch(body, /mock-|private upstream|refresh_token|access_token|code_verifier/)
  return { status: response.status, ...JSON.parse(body) }
}

async function untilState(state) {
  for (let n = 0; n < 120; n++) {
    const status = await connection()
    if (status.state === state) return status
    if (status.state === "failed") assert.fail("Codex login failed")
    await wait(30)
  }
  assert.fail(`Did not reach ${state}`)
}

test("Codex requires admin auth, a key and a completed login; cancellation and upstream errors stay private", async () => {
  for (const method of ["GET", "POST", "DELETE"])
    assert.equal((await connection(method, "test-webhook")).status, 401)
  assert.equal((await connection("POST")).state, "unavailable")
  assert.equal((await modelSettings(codex)).status, 409)
  await worker.dispose()
  await start(encryption)
  await connection("POST")
  const pending = await untilState("pending")
  assert.equal(pending.code, "ABCD-1234")
  assert.equal((await connection("POST")).state, "pending")
  assert.equal((await modelSettings(codex)).status, 409)
  assert.equal((await connection("DELETE")).state, "disconnected")
  assert.equal(login.attempts, 1)
  login.fail = true
  await connection("POST")
  await untilState("failed")
  login.fail = false
})

test("Codex authorizes only after approval, shares refresh across chats, survives restart and disconnects", async () => {
  await worker.dispose()
  await start(encryption)
  await connection("POST")
  await untilState("pending")
  login.approved = true
  await untilState("connected")
  const settings = await modelSettings()
  assert.equal((await settings.json()).current.provider, gemma.provider)
  const saved = await modelSettings(codex)
  assert.equal(saved.status, 200)
  assert.doesNotMatch(await saved.text(), /mock-|ABCD-1234/)
  for (const id of [101, 102]) await admin(id, "approve")
  await Promise.all([101, 102].map((id) => send(id, 71, "hello")))
  for (const id of [101, 102]) assert.equal((await delivered(id, 71)).text, "OpenAI reply")
  assert.equal(login.refreshes, 1)
  await worker.dispose()
  const state = join(directory, "state")
  let stored = false
  for (const entry of await readdir(state, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = await readFile(join(entry.parentPath, entry.name))
    if (file.includes("codex-credential")) stored = true
    for (const marker of ["mock-access.", "mock-refresh-", "mock-device-id", "ABCD-1234"])
      assert.ok(!file.includes(marker))
  }
  assert.ok(stored)
  await start(encryption)
  assert.equal((await connection()).state, "connected")
  await send(101, 72, "still connected")
  assert.equal((await delivered(101, 72)).text, "OpenAI reply")
  assert.equal(login.refreshes, 1)
  assert.equal((await connection("DELETE")).state, "disconnected")
  assert.equal((await modelSettings(codex)).status, 409)
  await send(101, 73, "signed out")
  assert.equal((await delivered(101, 73)).text, "目前無法取得回覆，請稍後再試。")
  assert.equal(login.requests, 3)
  await modelSettings(gemma)
})

test("Codex keeps the grant through an outage, handles invalid grants and ignores late refreshes after logout", async () => {
  await worker.dispose()
  await start(encryption)
  await admin(103, "approve")
  login.approved = true
  await connection("POST")
  await untilState("connected")
  assert.equal((await modelSettings(codex)).status, 200)
  login.refreshError = 503
  await send(103, 74, "during outage")
  assert.equal((await delivered(103, 74)).text, "目前無法取得回覆，請稍後再試。")
  assert.equal((await connection()).state, "connected")
  login.refreshError = 400
  await send(103, 75, "after revocation")
  assert.equal((await delivered(103, 75)).text, "目前無法取得回覆，請稍後再試。")
  await untilState("failed")
  login.refreshError = 0
  await connection("POST")
  await untilState("connected")
  login.hold = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
  await send(103, 76, "during logout")
  try {
    await Promise.race([
      login.hold.started.promise,
      wait(5000, null, { ref: false }).then(() => assert.fail("No refresh request")),
    ])
    await connection("DELETE")
  } finally {
    login.hold.resume.resolve()
  }
  assert.equal((await delivered(103, 76)).text, "目前無法取得回覆，請稍後再試。")
  assert.equal((await connection()).state, "disconnected")
  login.hold = undefined
  await modelSettings(gemma)
})
