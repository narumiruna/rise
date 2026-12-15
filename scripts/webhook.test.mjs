import assert from "node:assert/strict"
import { test } from "node:test"
import { deployedWorkerUrl, registerWebhook } from "./webhook.mjs"

const origin = "https://rise.fixture.workers.dev"
const url = `${origin}/telegram/TestBot`
const secrets = { BOT_TOKEN: "mock-bot", WEBHOOK_SECRET: "mock-webhook" }

test("only the last deployment can supply the Worker URL", () => {
  const record = (targets, workerName = "rise") =>
    JSON.stringify({ type: "deploy", worker_name: workerName, targets })
  const output = `${record([origin])}\n${record(["example.org", origin])}\n{"type":"build"}\n`
  assert.equal(deployedWorkerUrl(output), origin)
  assert.throws(() => deployedWorkerUrl(record([origin], "other")), /Webhook not registered/)
  for (const target of [
    "http://rise.fixture.workers.dev",
    `${origin}.invalid`,
    `${origin}/path`,
    "https://other.fixture.workers.dev",
  ]) {
    assert.throws(() => deployedWorkerUrl(output + record([target])), /Webhook not registered/)
  }
})

function telegram(t, current, registered = url) {
  const calls = []
  t.mock.method(globalThis, "fetch", async (target, options) => {
    const method = new URL(target).pathname.split("/").at(-1)
    assert.equal(target, `https://api.telegram.org/botmock-bot/${method}`)
    assert.equal(options.redirect, "error")
    assert.equal(options.method, "POST")
    calls.push(method)
    if (method === "getMe") return Response.json({ ok: true, result: { username: "TestBot" } })
    if (method === "getWebhookInfo") {
      return Response.json({
        ok: true,
        result: { url: calls.includes("setWebhook") ? registered : current },
      })
    }
    assert.equal(method, "setWebhook")
    assert.deepEqual(JSON.parse(options.body), {
      url,
      secret_token: secrets.WEBHOOK_SECRET,
      allowed_updates: ["message"],
    })
    return Response.json({ ok: true, result: true })
  })
  return calls
}

test("registers a new webhook, then verifies it", async (t) => {
  const calls = telegram(t, "")
  await registerWebhook(origin, secrets)
  assert.deepEqual(calls, ["getMe", "getWebhookInfo", "setWebhook", "getWebhookInfo"])
})

test("does not replace a different webhook or contact Telegram for an invalid origin", async (t) => {
  const calls = telegram(t, "https://other.example.org/telegram/TestBot")
  await assert.rejects(registerWebhook("https://example.org", secrets), /workers.dev/)
  assert.deepEqual(calls, [])
  await assert.rejects(registerWebhook(origin, secrets), /different webhook/)
  assert.deepEqual(calls, ["getMe", "getWebhookInfo"])
})

test("retrying the same URL fails if Telegram does not confirm it", async (t) => {
  const calls = telegram(t, url, "")
  await assert.rejects(registerWebhook(origin, secrets), /verification failed/)
  assert.deepEqual(calls, ["getMe", "getWebhookInfo", "setWebhook", "getWebhookInfo"])
})
