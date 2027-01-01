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
import { registerAdminTests } from "./admin.mjs"
import { gitOutbound, registerGitTests } from "./git.mjs"
import "./git-pack.mjs"
import { authorize, checkCodex, legacyGrant, login } from "./codex.mjs"
import { authorizeKimi, checkKimi, kimi } from "./kimi.mjs"
import { mcpOutbound, registerMcpTests } from "./mcp.mjs"
import { mcpOAuthOutbound, registerMcpOAuthTests } from "./mcp-oauth.mjs"
import { providerOutbound, registerProviderTests } from "./providers.mjs"
import { holdSandbox, registerWorkspaceTests, scriptResponse } from "./workspace.mjs"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const directory = await mkdtemp(join(tmpdir(), "rise-test-"))
const config = JSON.parse(await readFile(join(root, "wrangler.jsonc"), "utf8"))
const sandbox = JSON.parse(await readFile(join(root, "wrangler.sandbox.jsonc"), "utf8"))
const requests = []
const deliveries = []
const external = []
const privateMarkers = [
  "mock-access.",
  "mock-refresh-",
  "mock-device-id",
  "mock-authorization",
  "mock-verifier",
  "mock-kimi-",
  "mock-mcp-",
  "mock-xai-",
  "rotated-openai",
  "private upstream",
  "/rise-%5B",
  "unknown account",
  "mock-openai",
  "mock-anthropic",
  "test-admin",
  "test-webhook",
  "private-studio-key",
  "private-other-key",
  "catalog-key-",
  "ab".repeat(32),
]
const authMarkers = new Set()
const sensitive = (text) =>
  privateMarkers.some((marker) => text.includes(marker)) ||
  Array.from(authMarkers).some((marker) => text.includes(marker))
let leakedLog = false
let worker
let rejectNextDelivery = false
let slowRequest

function manifest(contents, fixture) {
  const modules = { "index.js": { type: "esm", contents } }
  if (fixture) modules["legacy.js"] = { type: "esm", contents: fixture }
  return { mainModule: fixture ? "legacy.js" : "index.js", modules }
}

// Exercise Pi's real OAuth client and stream parsers against simulated services.
async function outbound(request) {
  if (request.url === "https://gate.test/") return holdSandbox()
  const { origin, hostname, pathname } = new URL(request.url)
  if (hostname === "github.com") return gitOutbound(request)
  if (hostname === "mcp.example.com") return mcpOutbound(request)
  if (["docs.example.com", "accounts.example.com"].includes(hostname))
    return mcpOAuthOutbound(request)
  const extra = await providerOutbound(request, completion, responses)
  if (extra) return extra
  if (origin === "https://auth.openai.com") return authorize(request)
  if (origin === "https://auth.kimi.com") return authorizeKimi(request)
  if (origin === "https://auth.x.ai") return authorizeXai(request)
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
  if (origin === "https://api.x.ai") {
    assert.equal(request.headers.get("Authorization"), "Bearer mock-xai-refreshed")
    return responses(body, false)
  }
  if (origin === "https://api.kimi.com") {
    checkKimi(request, body)
    external.push(body)
    return completion("Kimi reply")
  }
  if (
    hostname === "api.openai.com" ||
    hostname === "api.anthropic.com" ||
    hostname === "chatgpt.com"
  ) {
    external.push(body)
    if (hostname === "chatgpt.com") checkCodex(request)
    else if (hostname === "api.openai.com") {
      assert.equal(pathname, "/v1/responses")
      const key = JSON.stringify(body).includes("new secret") ? "rotated-openai" : "mock-openai"
      assert.equal(request.headers.get("Authorization"), `Bearer ${key}`)
    } else {
      assert.equal(pathname, "/v1/messages")
      assert.equal(request.headers.get("x-api-key"), "mock-anthropic")
    }
    return responses(body, hostname === "api.anthropic.com")
  }
  assert.equal(request.url, "https://inference.test/")
  requests.push(body)
  const last = body.messages.at(-1).content
  if (last === "slow") {
    slowRequest.started.resolve()
    await slowRequest.resume.promise
  }
  if (last === "failure") return new Response("private failure details", { status: 400 })
  return scriptResponse(body, completion) ?? completion("Pi says ", last)
}

function responses(body, anthropic) {
  const events = []
  if (!anthropic) {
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

function completion(first, last = "") {
  const chunk = (delta, finish_reason = null) => {
    const event = { choices: [{ index: 0, delta, finish_reason }] }
    return `data: ${JSON.stringify(event)}\n\n`
  }
  return new Response(
    chunk({ role: "assistant", content: first }) +
      chunk({ content: last }) +
      chunk({}, "stop") +
      "data: [DONE]\n\n",
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  )
}

async function start(
  secrets = {},
  state = "state",
  shim = state.startsWith("legacy") ? "legacy" : null,
) {
  const seed = shim === "workspace-seed"
  const fixture =
    shim && !seed ? await readFile(new URL(`./${shim}.mjs`, import.meta.url), "utf8") : undefined
  const dev = { outboundService: { type: "fetcher", handler: outbound } }
  const compatibilityDate = config.compatibility_date
  const env = {
    ADMIN_TOKEN: { type: "text", value: "test-admin" },
    ...secrets,
    BOT_TOKEN: { type: "text", value: "fixture" },
    WEBHOOK_SECRET: { type: "text", value: "test-webhook" },
    [config.ai.binding]: { type: "worker", worker: "inference" },
  }
  if (!env.ADMIN_TOKEN) delete env.ADMIN_TOKEN
  for (const binding of config.durable_objects.bindings) {
    env[binding.name] = {
      type: "durable-object",
      worker: binding.script_name ?? config.name,
      exportName: binding.class_name,
    }
  }
  const gate = state === "workspace-gate"
  const wasm = (await readdir(directory)).find((file) => file.endsWith("-quickjs.wasm"))
  assert.ok(wasm)
  worker = new Miniflare({
    cf: false,
    // Exercise large clones with workerd's isolate limit, not the host's V8 default.
    unsafeRuntimeEnv: { WORKERD_ISOLATE_MEMORY_MB: "128" },
    resourcePersistencePath: join(directory, state),
    handleStructuredLogs({ message, level }) {
      if (sensitive(message) || /ABCD-1234|KIMI-1234|XAI-1234/.test(message)) leakedLog = true
      else if (level === "error" || level === "warn") console.error(message)
    },
    workers: [
      {
        dev,
        config: {
          name: config.name,
          compatibilityDate,
          compatibilityFlags: config.compatibility_flags,
          env,
          exports: config.exports,
          manifest: manifest(
            await readFile(join(directory, seed ? "workspace-seed.js" : "index.js"), "utf8"),
            fixture,
          ),
        },
      },
      {
        dev,
        config: {
          name: sandbox.name,
          compatibilityDate: sandbox.compatibility_date,
          exports: sandbox.exports,
          manifest: {
            mainModule: gate ? "gate.js" : "sandbox.js",
            modules: {
              ...(gate && {
                "gate.js": {
                  type: "esm",
                  contents: await readFile(new URL("./sandbox-gate.mjs", import.meta.url), "utf8"),
                },
              }),
              "sandbox.js": {
                type: "esm",
                contents: await readFile(join(directory, "sandbox.js"), "utf8"),
              },
              [wasm]: { type: "wasm", contents: await readFile(join(directory, wasm)) },
            },
          },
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
  for (const args of [[], ["-c", "wrangler.sandbox.jsonc"], ["apps/bot/test/workspace-seed.mjs"]]) {
    execFileSync("wrangler", ["deploy", ...args, "--dry-run", "--outdir", directory], {
      cwd: root,
      env: { ...process.env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
    })
  }
  await start()
})
after(async () => {
  await worker?.dispose()
  await rm(directory, { recursive: true, force: true })
  assert.ok(!leakedLog, "Worker logs contain private authentication data")
  assert.ok(
    !sensitive(JSON.stringify({ requests, external, deliveries })),
    "Private data in model or Telegram payloads",
  )
})

async function admin(id, action, token = "test-admin") {
  return worker.dispatchFetch("https://rise.test/api/chats", {
    method: action ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: action && JSON.stringify({ id, action }),
  })
}

function agent(model, token = "test-admin") {
  return worker.dispatchFetch("https://rise.test/api/agent", {
    method: model ? "PUT" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: model && JSON.stringify(model),
  })
}

// Allow a valid model first, then exercise the legacy selection route. Send
// invalid, unconfigured or unauthenticated requests unchanged.
async function modelSettings(model, token = "test-admin") {
  if (model?.modelId && token === "test-admin") {
    const { providers, current, allowed, thinkingLevel } = await (await agent()).json()
    const provider = providers.find((item) => item.id === model.provider)
    if (
      provider?.source &&
      provider.models.some((item) => item.id === model.modelId) &&
      !allowed.some((item) => item.provider === model.provider && item.modelId === model.modelId)
    ) {
      const response = await agent({ current, allowed: [...allowed, model], thinkingLevel })
      assert.equal(response.status, 200)
      assert.deepEqual((await response.json()).current, current)
    }
  }
  return agent(model, token)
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

async function delivered(id, messageId, timeoutMs = 5000) {
  for (let i = 0; i < timeoutMs; i += 20) {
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
  assert.deepEqual(settings.allowed, [gemma])
  assert.equal((await agent(glm)).status, 409)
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
const encryption = { ENCRYPTION_KEY: { type: "text", value: "ab".repeat(32) } }

async function assertSealed(name, key) {
  const state = join(directory, name)
  let stored = false
  for (const entry of await readdir(state, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = await readFile(join(entry.parentPath, entry.name))
    if (file.includes(key)) stored = true
    for (const marker of [...privateMarkers, "ABCD-1234", "KIMI-1234", "XAI-1234"])
      assert.ok(!file.includes(marker), "Plaintext authentication data in persistent storage")
  }
  assert.ok(stored, `Missing persisted ${key}`)
}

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
  const shared = await providerApi("login")
  assert.equal(shared.provider, codex.provider)
  assert.equal(shared.code, pending.code)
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
  await assertSealed("state", "provider:openai-codex-credential")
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

async function providerApi(path, body, status = 200, token = "test-admin") {
  const response = await worker.dispatchFetch(`https://rise.test/api/agent/${path}`, {
    method: body ? (path === "git" ? "PUT" : "POST") : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  })
  assert.equal(response.status, status)
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  const text = await response.text()
  assert.ok(!sensitive(text), "Provider API leaked OAuth data")
  return JSON.parse(text)
}

async function untilLogin(state, poll = () => providerApi("login")) {
  for (let n = 0; n < 120; n++) {
    const value = await poll()
    if ((value?.state ?? null) === state) return value
    await wait(30)
  }
  assert.fail(`Did not reach login state ${state}`)
}

async function restart(state, secrets = encryption, shim) {
  await worker.dispose()
  await start(secrets, state, shim)
}

const kimiModel = { provider: "kimi-coding", modelId: "kimi-for-coding" }
const kimiLogin = { action: "login", id: kimiModel.provider }

test("Kimi device login binds cancel to the admin, provider and operation; abandoned codes expire", async () => {
  await restart("kimi")
  await providerApi("login", undefined, 401, "test-webhook")
  await providerApi("providers", kimiLogin, 401, "test-webhook")
  await providerApi("providers/check", { id: kimiModel.provider }, 401, "test-webhook")
  assert.equal(kimi.attempts, 0)

  await providerApi("providers", kimiLogin)
  const pending = await untilLogin("pending")
  assert.equal(pending.provider, kimiModel.provider)
  assert.equal(pending.code, "KIMI-1234")
  assert.equal(pending.url, "https://www.kimi.com/device?user_code=KIMI-1234")
  assert.ok(pending.id && pending.expiresAt > Date.now())
  const cancel = { action: "cancel", id: pending.provider, operationId: pending.id }
  await providerApi("providers", cancel, 401, "test-webhook")
  await providerApi("providers", { ...cancel, id: codex.provider }, 409)
  await providerApi("providers", { ...cancel, operationId: "stale" }, 409)
  await providerApi("providers", { action: "login", id: codex.provider }, 409)
  assert.deepEqual(await providerApi("login"), pending)
  assert.equal((await providerApi("providers", cancel)).login, null)
  await providerApi("providers", cancel, 409)

  kimi.expiresIn = 1
  await providerApi("providers", kimiLogin)
  const short = await untilLogin("pending")
  assert.notEqual(short.id, pending.id)
  await providerApi("providers", cancel, 409)
  await untilLogin(null)
  assert.ok(Date.now() >= short.expiresAt)
  await providerApi("providers", { ...cancel, operationId: short.id }, 409)
  kimi.expiresIn = 600

  kimi.verification = "https://www.kimi.com.invalid/device"
  await providerApi("providers", kimiLogin)
  const failed = await untilLogin("failed")
  assert.equal(failed.url, undefined)
  assert.equal(failed.code, undefined)
  kimi.verification = "https://www.kimi.com/device"
  await providerApi("providers", kimiLogin)
  const abandoned = await untilLogin("pending")
  await restart("kimi")
  assert.equal(await providerApi("login"), null)
  await providerApi("providers", { ...cancel, operationId: abandoned.id }, 409)
  assert.deepEqual(await providerApi("providers/check", { id: kimiModel.provider }), {
    configured: false,
  })
})

test("Kimi approval persists without selecting a model; Pi refreshes only for inference", async () => {
  await restart("kimi")
  const id = kimiModel.provider
  const offset = kimi.refreshes
  await providerApi("providers", kimiLogin)
  await untilLogin("pending")
  kimi.approved = true
  await untilLogin(null)
  const settings = await (await agent()).json()
  assert.equal(settings.providers.find((p) => p.id === id).source, "oauth")
  assert.deepEqual(settings.current, gemma)
  assert.deepEqual(settings.allowed, [gemma])
  assert.equal(settings.login, null)
  assert.ok(!JSON.stringify(settings).includes("KIMI-1234"))
  await worker.dispose()
  await assertSealed("kimi", "provider:kimi-coding-credential")
  await start(encryption, "kimi")
  assert.deepEqual(await providerApi("providers/check", { id }), { configured: true })
  assert.equal((await modelSettings(kimiModel)).status, 200)
  assert.equal(kimi.refreshes, offset)
  assert.equal(kimi.requests, 0)
  await admin(104, "approve")
  await send(104, 80, "ask Kimi")
  assert.equal((await delivered(104, 80)).text, "Kimi reply")
  assert.equal(kimi.refreshes, offset + 1)
  await restart("kimi")
  await send(104, 81, "ask again")
  assert.equal((await delivered(104, 81)).text, "Kimi reply")
  assert.equal(kimi.refreshes, offset + 1)
  assert.equal(kimi.requests, 2)
  await providerApi("providers", { action: "disconnect", id })
  assert.deepEqual(await providerApi("providers/check", { id }), { configured: false })
})

let xaiRefreshes = 0
async function authorizeXai(request) {
  const form = new URLSearchParams(await request.text())
  if (new URL(request.url).pathname === "/oauth2/device/code") {
    return Response.json({
      verification_uri: "https://auth.x.ai/device",
      device_code: "mock-xai-device",
      user_code: "XAI-1234",
      interval: 1,
      expires_in: 60,
    })
  }
  assert.equal(new URL(request.url).pathname, "/oauth2/token")
  if (form.get("grant_type") === "refresh_token") {
    xaiRefreshes++
    assert.equal(form.get("refresh_token"), "mock-xai-refresh")
    return Response.json({ access_token: "mock-xai-refreshed", expires_in: 3600 })
  }
  assert.equal(form.get("device_code"), "mock-xai-device")
  return Response.json({
    access_token: "mock-xai-first",
    refresh_token: "mock-xai-refresh",
    expires_in: 5,
  })
}

test("xAI device login supports cancellation, approval, restart and refresh without rotating the refresh token", async () => {
  await restart("xai")
  const id = "xai"
  const login = { action: "login", id }
  await providerApi("providers", login)
  const pending = await untilLogin("pending")
  assert.equal(pending.code, "XAI-1234")
  await providerApi("providers", { action: "cancel", id, operationId: pending.id })
  await providerApi("providers", login)
  await untilLogin("pending")
  await untilLogin(null)
  await worker.dispose()
  await assertSealed("xai", "provider:xai-credential")
  await start(encryption, "xai")
  assert.deepEqual(await providerApi("providers/check", { id }), { configured: true })
  assert.equal(xaiRefreshes, 0)
  assert.equal((await modelSettings({ provider: id, modelId: "grok-4.3" })).status, 200)
  await admin(105, "approve")
  await send(105, 82, "ask xai")
  assert.equal((await delivered(105, 82)).text, "OpenAI reply")
  assert.equal(xaiRefreshes, 1)
  await providerApi("providers", { action: "disconnect", id })
  assert.deepEqual(await providerApi("providers/check", { id }), { configured: false })
})

async function legacyAccess() {
  return (await worker.getDurableObjectNamespace("ACCESS")).getByName("admin")
}

async function grants() {
  return JSON.parse(await (await legacyAccess()).grants())
}

const wrongKey = { ENCRYPTION_KEY: { type: "text", value: "cd".repeat(32) } }

test("upgrades the legacy queue, chat access, Pi history and encrypted Codex grant without replay", async () => {
  const state = "legacy-upgrade"
  const check = () => providerApi("providers/check", { id: codex.provider })
  const refreshes = login.refreshes
  const attempts = login.attempts
  await restart(state)
  await admin(201, "approve")
  await send(201, 1, "before upgrade")
  assert.equal((await delivered(201, 1)).text, "Pi says before upgrade")
  const old = await legacyGrant(encryption.ENCRYPTION_KEY.value)
  await (await legacyAccess()).seed(glm, old)
  const chats = await worker.getDurableObjectNamespace("CHATS")
  await chats.getByName("201").seed(glm)
  assert.equal((await grants()).legacy, true)
  await worker.dispose()
  await assertSealed(state, "codex-credential")

  await start(wrongKey, state)
  const settings = await (await agent()).json()
  assert.deepEqual(settings.current, glm)
  assert.deepEqual(settings.allowed, [glm])
  assert.deepEqual(await check(), { configured: false })
  const codexProvider = async () =>
    (await (await agent()).json()).providers.find((p) => p.id === codex.provider)
  assert.equal((await codexProvider()).credentialUnreadable, true)
  await providerApi("providers", { action: "login", id: codex.provider }, 409)
  assert.equal((await grants()).legacy, true)
  assert.equal((await grants()).source, null)
  assert.deepEqual(await (await admin()).json(), [
    { id: 201, paused: false },
    { id: 202, paused: true },
  ])
  assert.equal(await send(202, 1, "/stats"), null)
  assert.equal(await send(201, 3, "/stats"), "目前共 2 則訊息。")

  await restart(state)
  assert.deepEqual(await check(), { configured: true })
  assert.equal((await codexProvider()).credentialUnreadable, false)
  const converted = await grants()
  assert.equal(converted.legacy, false)
  assert.equal(converted.source, "oauth")
  assert.equal(converted.iv.length, 12)
  assert.notDeepEqual(converted.iv, [...old.iv])
  // A valid ciphertext in the wrong provider slot must not authenticate.
  await (await legacyAccess()).misbindGrant()
  assert.deepEqual(await providerApi("providers/check", { id: kimiModel.provider }), {
    configured: false,
  })
  assert.deepEqual(await check(), { configured: true })
  assert.deepEqual(await grants(), converted)
  assert.equal(login.refreshes, refreshes)
  assert.deepEqual((await (await agent()).json()).current, glm)

  // Wake the old job after changing the default. Repeated update IDs do not
  // enqueue either the already answered turn or the pending one again.
  const offset = requests.length
  assert.equal((await modelSettings(gemma)).status, 200)
  await send(201, 1, "before upgrade")
  await send(201, 2, "legacy queue")
  await send(201, 4, "after upgrade")
  assert.equal((await delivered(201, 2)).text, "Pi says legacy queue")
  assert.equal((await delivered(201, 4)).text, "Pi says after upgrade")
  assert.ok(!requests[offset].tools?.length)
  assert.equal(requests[offset + 1].tools[0].function.name, "codemode")
  assert.deepEqual(
    requests.slice(offset).map((r) => r.model),
    [glm.modelId, gemma.modelId],
  )
  assert.deepEqual(
    requests[offset].messages.filter((m) => m.role !== "system").map((m) => m.content),
    ["before upgrade", "Pi says before upgrade", "legacy queue"],
  )
  assert.equal(await send(201, 5, "/stats"), "目前共 3 則訊息。")
  assert.equal((await modelSettings(codex)).status, 200)
  await admin(202, "resume")
  await send(202, 2, "use migrated grant")
  assert.equal((await delivered(202, 2)).text, "OpenAI reply")
  assert.equal(login.refreshes, refreshes + 1)
  const rotated = await grants()
  assert.notDeepEqual(rotated.iv, converted.iv)

  await restart(state, wrongKey)
  assert.deepEqual(await check(), { configured: false })
  assert.deepEqual(await grants(), rotated)
  await restart(state)
  assert.deepEqual(await check(), { configured: true })
  assert.deepEqual((await (await agent()).json()).current, codex)
  await send(202, 3, "restored key")
  assert.equal((await delivered(202, 3)).text, "OpenAI reply")
  assert.equal(login.refreshes, refreshes + 1)
  assert.equal(login.attempts, attempts)
  await restart(state, wrongKey)
  assert.deepEqual(await check(), { configured: false })
  assert.equal((await codexProvider()).credentialUnreadable, true)
  await providerApi("providers", { action: "disconnect", id: codex.provider })
  assert.equal((await codexProvider()).credentialUnreadable, false)
  assert.equal((await grants()).legacy, false)
  // A stale legacy entry restored alongside the newer disconnect record
  // cannot silently reauthorize an account.
  await (await legacyAccess()).restoreLegacyGrant(old)
  assert.equal((await grants()).legacy, true)
  await restart(state)
  assert.equal((await connection()).state, "disconnected")
  assert.deepEqual(await check(), { configured: false })
  assert.deepEqual((await (await agent()).json()).current, codex)
  assert.equal(await send(201, 6, "/stats"), "目前共 3 則訊息。")
  assert.equal(await send(202, 4, "/stats"), "目前共 2 則訊息。")
  assert.deepEqual(
    deliveries.filter((d) => d.chat_id === 201).map((d) => d.reply_parameters.message_id),
    [1, 2, 4],
  )
  login.approved = true
  await providerApi("providers", { action: "login", id: codex.provider })
  await untilState("connected")
  assert.equal((await codexProvider()).source, "oauth")
})

test("disconnect before reading a legacy grant is durable; a stale model is not silently replaced", async () => {
  const state = "legacy-disconnect"
  const stale = { provider: codex.provider, modelId: "retired-model" }
  await restart(state)
  await (await legacyAccess()).seed(stale, await legacyGrant(encryption.ENCRYPTION_KEY.value))
  await restart(state)
  assert.deepEqual((await (await agent()).json()).current, stale)
  assert.equal((await grants()).legacy, true)
  assert.equal((await connection("DELETE")).state, "disconnected")
  await restart(state)
  assert.equal((await grants()).legacy, false)
  assert.equal((await connection()).state, "disconnected")
  assert.deepEqual((await (await agent()).json()).current, stale)
  const repaired = await agent({ current: gemma, allowed: [gemma], thinkingLevel: "off" })
  assert.equal(repaired.status, 200)
  assert.deepEqual((await repaired.json()).current, gemma)
  await restart("state")
})

const session = async (id) =>
  (await worker.getDurableObjectNamespace("CHATS")).getByName(String(id))

async function setGit(enabled) {
  const { revision } = await providerApi("git")
  return providerApi("git", { enabled, revision })
}

const workspaceFixtures = {
  restart,
  admin,
  send,
  delivered,
  requests,
  deliveries,
  modelSettings,
  gemma,
  glm,
  rejectDelivery: () => {
    rejectNextDelivery = true
  },
  session,
  access: async () => (await worker.getDurableObjectNamespace("ACCESS")).getByName("admin"),
}
registerWorkspaceTests(workspaceFixtures)
registerGitTests({ ...workspaceFixtures, setGit })

const mcpFixtures = {
  access: async () => (await worker.getDurableObjectNamespace("ACCESS")).getByName("admin"),
  fetch: (...args) => worker.dispatchFetch(...args),
  api: providerApi,
  admin,
  send,
  delivered,
  deliveries,
  requests,
  restart,
  assertSealed,
  encryption,
  rejectDelivery: () => {
    rejectNextDelivery = true
  },
}
registerMcpTests({ ...mcpFixtures, session, setGit })
registerMcpOAuthTests({ ...mcpFixtures, sensitive })

registerProviderTests({
  start,
  session,
  stop: () => worker.dispose(),
  admin,
  send,
  delivered,
  deliveries,
  assertSealed,
  fetch: (...args) => worker.dispatchFetch(...args),
  external,
  encryption,
})

registerAdminTests({
  restart,
  fetch: (...args) => worker.dispatchFetch(...args),
  access: legacyAccess,
  untilLogin,
  send,
  delivered,
  glm,
  encryption,
  privateMarkers,
  authMarkers,
  assertSealed,
})
