import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all"
import { clonePrompt, duringTransfer, serve, traffic } from "./git.mjs"
import { duringScript, scriptPrompt, scriptResponse } from "./workspace.mjs"

const gemma = { provider: "cloudflare-workers-ai", modelId: "@cf/google/gemma-4-26b-a4b-it" }
const openai = { provider: "openai", modelId: "gpt-5.4-mini" }
const custom = {
  id: "studio",
  name: "Studio",
  endpoint: "https://one.example.com/v1",
  modelIds: ["sample"],
}
const selection = { provider: custom.id, modelId: "sample" }
const failure = "目前無法取得回覆，請稍後再試。"
const upstream = []
let hold
let discovery = "normal"

export async function providerOutbound(request, completion, responses) {
  const { hostname, pathname, origin } = new URL(request.url)
  const key =
    request.headers.get("x-api-key") ??
    request.headers.get("Authorization")?.replace(/^Bearer /, "")
  if (key?.startsWith("catalog-key-")) {
    const body = await request.json()
    const id = key.slice("catalog-key-".length)
    const model = getBuiltinModel(id, body.model)
    assert.ok(model)
    assert.equal(origin, new URL(model.baseUrl).origin)
    if (model.api === "openai-completions") return completion("catalog reply")
    return responses(body, model.api === "anthropic-messages")
  }
  if (!hostname.endsWith(".example.com")) return
  const record = { hostname, pathname }
  upstream.push(record)
  assert.equal(key, hostname === "one.example.com" ? "private-studio-key" : "private-other-key")
  if (pathname.endsWith("/models")) {
    if (discovery === "redirect")
      return Response.redirect("https://blocked.example.com/v1/models", 302)
    if (discovery === "large") return new Response(" ".repeat(140000))
    if (discovery === "many") return Response.json({ data: Array(101).fill({ id: "id" }) })
    if (discovery === "echo") return Response.json({ data: [{ id: key }] })
    if (discovery === "slow") await pause()
    return Response.json({ data: [{ id: "sample" }, { id: "studio/next" }] })
  }
  assert.equal(pathname, "/v1/chat/completions")
  const body = await request.json()
  record.messages = JSON.stringify(body.messages)
  const text = body.messages.at(-1).content
  if (body.messages[0]?.content?.startsWith("You are a context summarization assistant"))
    return new Response("Service unavailable", { status: 503 })
  if (text === "hold" || text === "trigger summary") await pause()
  if (text === "redirect")
    return Response.redirect("https://blocked.example.com/v1/chat/completions", 307)
  return scriptResponse(body, completion) ?? completion("studio reply")
}

async function pause() {
  hold.started.resolve()
  await hold.resume.promise
}

async function whileHeld(start, change) {
  hold = { started: Promise.withResolvers(), resume: Promise.withResolvers() }
  const pending = start()
  try {
    await Promise.race([
      hold.started.promise,
      wait(5000, null, { ref: false }).then(() => assert.fail("Request not started")),
    ])
    await change()
  } finally {
    hold.resume.resolve()
  }
  return pending
}

export function registerProviderTests({
  start,
  session,
  stop,
  send,
  admin,
  delivered,
  fetch,
  external,
  assertSealed,
  deliveries,
  encryption,
}) {
  const env = {
    ...encryption,
    OPENAI_API_KEY: { type: "text", value: "mock-openai" },
  }
  async function restart(state, bindings = env) {
    await stop()
    await start(bindings, state)
  }
  async function api(path, body, status = 200, token = "test-admin") {
    const response = await fetch(`https://rise.test/api/agent${path}`, {
      method: !body ? "GET" : path ? "POST" : "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    })
    assert.equal(
      response.status,
      status,
      `${body?.action ?? path} ${body?.id ?? body?.current?.provider ?? ""}: ${response.status} instead of ${status}`,
    )
    assert.equal(response.headers.get("cache-control"), "no-store")
    const text = await response.text()
    assert.doesNotMatch(
      text,
      /private-studio-key|private-other-key|catalog-key-|mock-openai|test-admin/,
    )
    return JSON.parse(text)
  }
  const action = (body, status) => api("/providers", body, status)
  const check = (id) => api("/providers/check", { id })
  const discover = (status) =>
    api("/providers/discover", { id: custom.id, endpoint: custom.endpoint }, status)
  const save = (provider, status) => action({ action: "save", provider }, status)
  const connect = (
    key,
    id = custom.id,
    status,
    endpoint = id === custom.id ? custom.endpoint : undefined,
  ) => action({ action: "setKey", key, id, endpoint }, status)
  const policy = (current, allowed, thinkingLevel = "off", status) =>
    api("", { current, allowed, thinkingLevel }, status)

  test("Provider inventory, auth sources and policy never expose stored credentials or silently fall back", async () => {
    await restart("providers", {})
    const initial = await api("")
    assert.deepEqual(initial.allowed, [gemma])
    assert.equal(initial.encryptionAvailable, false)
    assert.equal(initial.providers.find((p) => p.id === gemma.provider).source, "binding")
    assert.match(
      initial.providers.find((p) => p.id === "github-copilot").unavailable,
      /GitHub account/,
    )
    for (const provider of initial.providers) {
      if (provider.unavailable) assert.doesNotMatch(provider.unavailable, /\p{Script=Han}/u)
    }
    assert.ok(initial.providers.find((p) => p.id === "kimi-coding").oauth)
    assert.deepEqual(
      initial.providers
        .filter((p) => p.oauth)
        .map((p) => p.id)
        .sort(),
      ["kimi-coding", "openai-codex", "xai"],
    )
    for (const path of ["/providers", "/providers/check", "/providers/discover", "/login"])
      await api(path, path === "/login" ? undefined : { id: "openai" }, 401, "test-webhook")
    await connect("private-other-key", "openai", 409)
    await connect("private-other-key", gemma.provider, 400)
    await connect("invalid\nkey", "openai", 400)
    await connect("a".repeat(132000), "openai", 400)
    await action({ action: "login", id: "openai" }, 400)
    await api("", openai, 409)
    await restart("providers")
    assert.equal((await check("openai")).configured, true)
    await api("", openai, 409)
    await policy(openai, [gemma], "off", 409)
    await policy(openai, [gemma, openai], "unsupported", 400)
    await policy(gemma, [gemma, gemma], "off", 400)
    await policy(gemma, [gemma, { provider: "unknown", modelId: "bad" }], "off", 400)
    const added = await policy(gemma, [gemma, openai])
    assert.deepEqual(added.current, gemma)
    await connect("private-other-key", "openai")
    const getSource = async () => (await api("")).providers.find((p) => p.id === "openai").source
    assert.equal(await getSource(), "apiKey")
    await stop()
    await assertSealed("providers", "provider:openai-credential")
    await start({ ...env, ENCRYPTION_KEY: { type: "text", value: "cd".repeat(32) } }, "providers")
    await connect("private-studio-key", "openai", 409)
    await action({ action: "useSecret", id: "openai" }, 409)
    assert.equal((await check("openai")).configured, false)
    await restart("providers")
    assert.equal(await getSource(), "apiKey")
    assert.equal((await check("openai")).configured, true)
    await action({ action: "disconnect", id: "openai" })
    await restart("providers")
    assert.equal(await getSource(), null)
    assert.equal((await check("openai")).configured, false)
    await policy(openai, [openai], "high", 409)
    await action({ action: "useSecret", id: "openai" })
    assert.equal(await getSource(), "secret")
    await policy(openai, [openai], "high")
    await admin(301, "approve")
    await send(301, 101, "think harder")
    assert.equal((await delivered(301, 101)).text, "OpenAI reply")
    assert.equal(external.at(-1).reasoning.effort, "high")
    await policy(openai, [openai], "low")
    await send(301, 102, "think less")
    assert.equal((await delivered(301, 102)).text, "OpenAI reply")
    assert.equal(external.at(-1).reasoning.effort, "low")
    assert.match(JSON.stringify(external.at(-1)), /think harder/)
    await restart("providers", {
      ...env,
      OPENAI_API_KEY: { type: "text", value: "rotated-openai" },
    })
    await send(301, 103, "new secret")
    assert.equal((await delivered(301, 103)).text, "OpenAI reply")
    assert.doesNotMatch(JSON.stringify(external.at(-1)), /think harder|think less/)
  })

  test("Unreadable API keys require a disconnect before replacement and never fall back", async () => {
    const state = "unreadable-keys"
    await restart(state)
    await save(custom)
    await connect("private-studio-key")
    await connect("private-other-key", "openai")
    await restart(state, {})
    const missingKey = await api("")
    assert.deepEqual(
      missingKey.providers
        .filter((p) => p.credentialUnreadable)
        .map((p) => p.id)
        .sort(),
      ["openai", custom.id],
    )
    await restart(state, { ...env, ENCRYPTION_KEY: { type: "text", value: "cd".repeat(32) } })
    for (const id of ["openai", custom.id]) {
      assert.deepEqual(await check(id), { configured: false })
      const provider = (await api("")).providers.find((p) => p.id === id)
      assert.equal(provider.source, null)
      assert.equal(provider.credentialUnreadable, true)
      await connect("private-other-key", id, 409)
      const updated = await action({ action: "disconnect", id })
      const cleared = updated.providers.find((p) => p.id === id)
      assert.equal(cleared.source, null)
      assert.equal(cleared.credentialUnreadable, false)
      await connect("private-other-key", id)
      assert.deepEqual(await check(id), { configured: true })
    }
  })

  test("Provider catalog exercises a chat model for each advertised Pi API key provider", async () => {
    await restart("catalog", encryption)
    const { providers } = await api("")
    const usable = providers.filter((p) => p.apiKey)
    assert.ok(usable.length > 20)
    await admin(302, "approve")
    for (const [i, p] of usable.entries()) {
      const model = p.models[0]
      assert.ok(model, p.id)
      await connect(`catalog-key-${p.id}`, p.id)
      assert.equal((await check(p.id)).configured, true, p.id)
      const current = { provider: p.id, modelId: model.id }
      await policy(current, [current], model.thinkingLevels[0])
      await send(302, 200 + i, "catalog check")
      const answer = (await delivered(302, 200 + i)).text
      assert.match(answer, /^(OpenAI|Anthropic|catalog) reply$/, p.id)
    }
  })

  test("Custom providers accept public HTTPS endpoints and reject unsafe URLs, redirects and stale discovery", async () => {
    await restart("custom")
    const before = upstream.length
    assert.equal("customOrigins" in (await api("")), false)
    for (const endpoint of [
      "http://one.example.com",
      "https://one.example.com@evil.example.com",
      "https://user@one.example.com",
      "https://one.example.com/v1?secret=key",
      "https://one.example.com/v1#section",
      "https://one.example.com/v1/",
      "https://one.example.com/a/../b",
      "https://one.example.com/a/%2e%2e/b",
      "https://127.0.0.1",
      "https://192.168.1.1",
      "https://192.0.2.1",
      "https://[::1]",
      "https://localhost",
      "https://dev.test",
      "https://dev.invalid",
      "https://dev.example",
      "https://dev.localhost",
      "https://dev.internal",
      "https://dev.lan",
      "https://dev.arpa",
      "https://dev.home",
      "https://dev.local",
      "https://dev.onion",
      "https://one.example.com:443",
      "https://one.example.com:8800",
    ]) {
      await save({ ...custom, endpoint }, 400)
    }
    await save({ ...custom, id: "openai" }, 400)
    await save({ ...custom, modelIds: ["bad\nvalue"] }, 400)
    await save(custom)
    await discover(409)
    await action({ action: "login", id: custom.id }, 400)
    await connect("private-studio-key")
    assert.equal((await check(custom.id)).configured, true)
    assert.equal(upstream.length, before)
    assert.deepEqual((await discover()).modelIds, ["sample", "studio/next"])
    for (discovery of ["many", "large", "echo", "redirect"]) await discover(502)
    assert.equal(upstream.length, before + 5)
    assert.deepEqual((await api("")).allowed, [gemma])
    const endpoint = "https://other.example.com/v1"
    discovery = "slow"
    await whileHeld(
      () => discover(409),
      () => save({ ...custom, endpoint }),
    )
    discovery = "normal"
    assert.equal((await check(custom.id)).configured, false)
    await restart("custom", encryption)
    await connect("private-studio-key", custom.id, 409)
    await connect("private-other-key", custom.id, 200, endpoint)
    const result = await api("/providers/discover", { id: custom.id, endpoint })
    assert.deepEqual(result.modelIds, ["sample", "studio/next"])
    assert.deepEqual(upstream.at(-1), { hostname: "other.example.com", pathname: "/v1/models" })
    await action({ action: "remove", id: custom.id })
    await restart("custom", encryption)
    assert.ok(!(await api("")).providers.some((p) => p.id === custom.id))
  })

  test("Workspace: A → B → A isolates files and store across providers, revisions and endpoints", async () => {
    const id = 420
    const state = "workspace-providers"
    await restart(state)
    await save(custom)
    await connect("private-studio-key")
    const select = (current) => policy(current, [gemma, selection])
    await select(gemma)
    await admin(id, "approve")
    const round = async (n, name) => {
      await send(
        id,
        n,
        scriptPrompt(
          n,
          `
        const path="/workspace/todo.md"
        const old=await tools.read({path}).catch(()=>"missing")
        const previous=load("owner") ?? "none"
        await tools.write({path,content:"${name}"})
        store("owner","${name}")
        return [old,previous]`,
        ),
      )
      return (await delivered(id, n)).text
    }
    assert.match(await round(90, "A"), /\["missing","none"\]/)
    await select(selection)
    assert.match(await round(91, "B"), /\["missing","none"\]/)
    await select(gemma)
    assert.match(await round(92, "A2"), /\["A","A"\]/)
    await restart(state)
    await select(selection)
    assert.match(await round(93, "B2"), /\["B","B"\]/)
    assert.doesNotMatch(upstream.at(-1).messages, /workspace 9[012]|A2|rise-%5B/)
    await connect("private-studio-key")
    assert.match(await round(94, "B3"), /\["missing","none"\]/)
    const endpoint = "https://two.example.com/v1"
    await save({ ...custom, endpoint })
    await connect("private-other-key", custom.id, 200, endpoint)
    assert.match(await round(95, "C"), /\["missing","none"\]/)
    assert.doesNotMatch(upstream.at(-1).messages, /workspace 9[0-4]|B3|rise-%5B/)
    await select(gemma)
    assert.match(await round(96, "A3"), /\["A2","A2"\]/)
  })

  test("Git: switching accounts isolates repositories and key rotation cancels pending transfers", async () => {
    const id = 8132
    await restart("git-providers")
    await save(custom)
    await connect("private-studio-key")
    const select = (current) => policy(current, [gemma, selection])
    await select(gemma)
    await admin(id, "approve")
    serve()
    await send(id, 501, clonePrompt(501))
    assert.match((await delivered(id, 501)).text, /已複製/)
    const inspect = async (n) => {
      const code = 'return await tools.git_branch({dir:"/workspace/demo"}).catch(()=>"absent")'
      await send(id, n, scriptPrompt(n, code))
      return (await delivered(id, n)).text
    }
    await select(selection)
    assert.match(await inspect(502), /absent/)
    await select(gemma)
    assert.match(await inspect(503), /main/)
    assert.equal(traffic.length, 2)
    await select(selection)
    await duringTransfer(
      () => send(id, 504, clonePrompt(504)),
      () => connect("private-studio-key"),
    )
    assert.match(await inspect(505), /absent/)
    assert.equal(traffic.length, 1)
    assert.ok(!deliveries.some((d) => d.chat_id === id && d.reply_parameters.message_id === 504))
  })

  test("Workspace: background summaries cannot retry under a new credential revision", async () => {
    const id = 442
    const state = "workspace-summary"
    await restart(state)
    await save(custom)
    await connect("private-studio-key")
    await policy(selection, [selection])
    await admin(id, "approve")
    await send(id, 246, scriptPrompt(246, 'return "first revision"'))
    assert.match((await delivered(id, 246)).text, /first revision/)

    await stop()
    await start(env, state, "workspace-seed")
    await (await session(id)).enableBackgroundSummary()
    await restart(state)
    const before = upstream.length
    await whileHeld(
      () => send(id, 247, "trigger summary"),
      async () => {
        const summary = () =>
          upstream
            .slice(before)
            .find((r) => r.messages?.includes("context summarization assistant"))
        for (let i = 0; i < 100 && !summary(); i++) await wait(10)
        assert.match(summary()?.messages ?? "", /first revision/)
      },
    )
    assert.equal((await delivered(id, 247)).text, "studio reply")

    await connect("private-studio-key")
    const offset = upstream.length
    await whileHeld(
      () => send(id, 248, "hold"),
      async () => {
        // Keep the next generation active beyond Pi's 500 ms retry backoff.
        await wait(900)
        assert.equal(upstream.length, offset + 1)
        assert.doesNotMatch(upstream.at(-1).messages, /first revision/)
      },
    )
    assert.equal((await delivered(id, 248)).text, "studio reply")
  })

  test("Workspace: rotating credentials during a script blocks its next call and stale reply", async () => {
    const id = 421
    await restart("workspace-gate")
    await save(custom)
    await connect("private-studio-key")
    await policy(selection, [selection])
    await admin(id, "approve")
    const prompt = scriptPrompt(
      97,
      `/* hold */
      await tools.write({path:"/workspace/x",content:"first"})
      await tools.write({path:"/workspace/x",content:"second"})
      return "stale"`,
    )
    const offset = upstream.length
    await duringScript(
      () => send(id, 97, prompt),
      () => connect("private-studio-key"),
    )
    await send(id, 98, "new account")
    assert.equal((await delivered(id, 98)).text, "studio reply")
    assert.equal(deliveries.filter((d) => d.chat_id === id).length, 1)
    assert.equal(upstream.length, offset + 2)
    assert.doesNotMatch(upstream.at(-1).messages, /first|second|workspace 97/)
  })

  test("Custom provider endpoint changes isolate context and revoke queued requests; removed permissions stop retries", async () => {
    await restart("isolation")
    await save(custom)
    await connect("private-studio-key")
    await policy(selection, [gemma, selection])
    await action({ action: "remove", id: custom.id }, 409)
    await save({ ...custom, modelIds: [] }, 409)
    await admin(303, "approve")
    const before = upstream.length
    await whileHeld(
      () => send(303, 301, "hold"),
      async () => {
        await send(303, 302, "old destination only")
        await save({ ...custom, endpoint: "https://two.example.com/v1" })
        await connect("private-studio-key", custom.id, 409)
        await connect("private-other-key", custom.id, 200, "https://two.example.com/v1")
      },
    )
    assert.equal((await delivered(303, 302)).text, failure)
    assert.equal(upstream.length, before + 1)
    await send(303, 303, "new destination")
    assert.equal((await delivered(303, 303)).text, "studio reply")
    assert.equal(upstream.at(-1).hostname, "two.example.com")
    assert.doesNotMatch(upstream.at(-1).messages, /hold|old destination only|private-/)
    await send(303, 304, "redirect")
    assert.equal((await delivered(303, 304)).text, failure)
    assert.ok(!upstream.some((r) => r.hostname === "blocked.example.com"))
    const count = upstream.length
    await whileHeld(
      () => send(303, 305, "hold"),
      async () => {
        await send(303, 306, "no longer allowed")
        await policy(gemma, [gemma])
      },
    )
    assert.equal((await delivered(303, 306)).text, failure)
    assert.equal((await check(custom.id)).configured, true)
    assert.equal(upstream.length, count + 1)
    await action({ action: "remove", id: custom.id })
  })
}
