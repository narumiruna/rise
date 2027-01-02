import assert from "node:assert/strict"
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { test } from "node:test"
import cfConfig, { readWorker } from "../apps/bot/cloudflare.config.ts"
import { deploy } from "./deploy.mjs"
import { webhookFor } from "./webhook.mjs"

// The migration applies to this exact pair of hosts, even in a self-hosted checkout.
const domain = "rise.narumi.dev"
const { deployedWorkerUrl, registerWebhook } = webhookFor({ domains: [domain], workersDev: false })
const origin = `https://${domain}`
const customTarget = `${domain} (custom domain)`
const previous = "https://rise.narumitw.workers.dev"
const url = `${origin}/telegram/TestBot`
const secrets = { BOT_TOKEN: "mock-bot", WEBHOOK_SECRET: "mock-webhook" }

function record(targets, workerName = "rise", version = "mock-version") {
  return JSON.stringify({ type: "deploy", worker_name: workerName, version_id: version, targets })
}

test("only the last deployment can supply the Worker URL", () => {
  const output = `${record([previous])}\n${record([previous, customTarget])}\n{"type":"build"}\n`
  assert.equal(deployedWorkerUrl(output), origin)
  assert.equal(deployedWorkerUrl(record([origin])), origin)
  assert.throws(() => deployedWorkerUrl(record([customTarget], "other")), /Webhook not registered/)
  for (const target of [
    previous,
    "https://rise.fixture.workers.dev",
    `http://${domain}`,
    `${domain}.invalid (custom domain)`,
    `${customTarget} [production: disabled]`,
    `${origin}.invalid`,
    `${origin}/path`,
    "https://other.fixture.workers.dev",
  ]) {
    assert.throws(() => deployedWorkerUrl(output + record([target])), /Webhook not registered/)
  }
})

function telegram(t, current, { expected = url, registered = expected } = {}) {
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
      url: expected,
      secret_token: secrets.WEBHOOK_SECRET,
      allowed_updates: ["message"],
    })
    return Response.json({ ok: true, result: true })
  })
  return calls
}

const registration = ["getMe", "getWebhookInfo", "setWebhook", "getWebhookInfo"]

test("registers a new webhook, then verifies it", async (t) => {
  const calls = telegram(t, "")
  await registerWebhook(origin, secrets)
  assert.deepEqual(calls, registration)
})

test("does not replace a different webhook or contact Telegram for an invalid origin", async (t) => {
  const calls = telegram(t, "https://other.example.org/telegram/TestBot")
  for (const value of [
    previous,
    "https://rise.fixture.workers.dev",
    "https://example.org",
    `${origin}.invalid`,
    `${origin}@example.org`,
    `${origin}/path`,
    `${origin}?query`,
    `http://${domain}`,
  ]) {
    await assert.rejects(registerWebhook(value, secrets), /HTTPS/)
  }
  assert.deepEqual(calls, [])
  await assert.rejects(registerWebhook(origin, secrets), /different webhook/)
  assert.deepEqual(calls, ["getMe", "getWebhookInfo"])
})

test("moves this bot's previous webhook directly to the configured custom domain", async (t) => {
  const calls = telegram(t, `${previous}/telegram/TestBot`)
  await registerWebhook(undefined, secrets)
  assert.deepEqual(calls, registration)
})

test("migration cannot replace a different bot, host or path", async (t) => {
  for (const current of [
    `${previous}/telegram/AnotherBot`,
    "https://rise.another.workers.dev/telegram/TestBot",
    `${previous}/telegram/TestBot?other`,
    `${previous}.invalid/telegram/TestBot`,
  ]) {
    await t.test(current, async (t) => {
      const calls = telegram(t, current)
      await assert.rejects(registerWebhook(origin, secrets), /different webhook/)
      assert.deepEqual(calls, ["getMe", "getWebhookInfo"])
    })
  }
})

test("a self-hosted domain cannot take over the previous webhook", async (t) => {
  const custom = webhookFor({ domains: ["rise.example.org"], workersDev: true })
  const calls = telegram(t, `${previous}/telegram/TestBot`)
  assert.throws(() => custom.deployedWorkerUrl(record([previous])), /Webhook not registered/)
  await assert.rejects(custom.registerWebhook(undefined, secrets), /different webhook/)
  assert.deepEqual(calls, ["getMe", "getWebhookInfo"])
})

test("workers.dev-only registration requires an explicit deployment URL", async (t) => {
  const worker = webhookFor({ workersDev: true })
  const address = "https://rise.fixture.workers.dev"
  const calls = telegram(t, "", { expected: `${address}/telegram/TestBot` })
  await assert.rejects(worker.registerWebhook(undefined, secrets), /HTTPS/)
  assert.deepEqual(calls, [])
  await worker.registerWebhook(worker.deployedWorkerUrl(record([address])), secrets)
  assert.deepEqual(calls, registration)
})

test("retrying the same URL fails if Telegram does not confirm it", async (t) => {
  const calls = telegram(t, url, { registered: "" })
  await assert.rejects(registerWebhook(origin, secrets), /verification failed/)
  assert.deepEqual(calls, registration)
})

const sandbox = "wrangler.sandbox.jsonc"
const rise = "wrangler.jsonc"
const source = readWorker("rise")
const host = source.routes?.[0]?.pattern
const deployedOrigin = host ? `https://${host}` : "https://rise.fixture.workers.dev"
const deployedTarget = host ? `${host} (custom domain)` : deployedOrigin
const settings = { ...secrets, ADMIN_TOKEN: "mock-admin", ENCRYPTION_KEY: "ab".repeat(32) }

test("checks all Rise settings before deploying the sandbox", async (t) => {
  const run = t.mock.fn()
  const calls = telegram(t, "")
  for (const name of Object.keys(settings)) {
    await assert.rejects(
      deploy({ args: ["--webhook"], settings: { ...settings, [name]: "" }, env: {}, run }),
      new RegExp(name),
    )
  }
  assert.equal(run.mock.callCount(), 0)
  assert.deepEqual(calls, [])
})

test("cf refuses a CI override that would deploy both Workers to the same name", async (t) => {
  const run = t.mock.fn()
  await assert.rejects(
    deploy({ args: ["--cf"], settings, env: { CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: "rise" }, run }),
    /CLOUDFLARE_CI_OVERRIDE_WORKER_NAME/,
  )
  assert.equal(run.mock.callCount(), 0)
})

function deployment(t, args, fail) {
  const calls = telegram(t, "", { expected: `${deployedOrigin}/telegram/TestBot` })
  const result = deploy({
    args,
    settings: { ...settings, UNRELATED: "ignored" },
    env: { ...settings, CLOUDFLARE_ACCOUNT_ID: "mock-account" },
    run(command, flags, { env, cwd }) {
      const cf = args.includes("--cf")
      const { WRANGLER_OUTPUT_FILE_PATH: output, ...variables } = env
      assert.deepEqual(variables, {
        CLOUDFLARE_ACCOUNT_ID: "mock-account",
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
      })
      if (command === "npm") {
        assert.ok(cf)
        assert.deepEqual(calls, [])
        assert.deepEqual(flags, ["run", "build:web"])
        assert.equal(cwd, undefined)
        assert.equal(output, undefined)
        calls.push("build:web")
        if (fail === "build:web") throw new Error("Deployment failed")
        return
      }
      assert.equal(command, cf ? "cf" : "wrangler")
      assert.equal(cwd, cf ? "apps/bot" : undefined)
      const config = calls.includes(sandbox) ? rise : sandbox
      const name = config === sandbox ? "rise-sandbox" : "rise"
      calls.push(config)
      const expected = cf
        ? ["deploy", "--mode", name, "--worker", name]
        : ["deploy", "--config", config, "--strict"]
      if (args.includes("--dry-run")) expected.push("--dry-run")
      if (config === rise) {
        const file = flags.at(-1)
        expected.push("--secrets-file", file)
        assert.ok(isAbsolute(file), "The secrets path must not depend on the child process cwd")
        assert.equal(statSync(file).mode & 0o777, 0o600)
        assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings)
      }
      assert.deepEqual(flags, expected)
      if (output) {
        assert.ok(!args.includes("--dry-run"))
        assert.ok(isAbsolute(output), "The report path must not depend on the child process cwd")
        if (!cf) assert.equal(config, rise)
        writeFileSync(output, record(config === rise ? [deployedTarget] : [], name))
      }
      if (config === fail) throw new Error("Deployment failed")
    },
  })
  return { calls, result }
}

test("deploys the sandbox first and sends secrets only to Rise", async (t) => {
  const { calls, result } = deployment(t, [])
  await result
  assert.deepEqual(calls, [sandbox, rise])
})

function useTempDir(t, path) {
  const key = process.platform === "win32" ? "TEMP" : "TMPDIR"
  const previous = process.env[key]
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  process.env[key] = path
}

test("cf can use reports and secrets from a relative TMPDIR", async (t) => {
  useTempDir(t, ".")
  const { calls, result } = deployment(t, ["--cf", "--webhook"])
  await result
  assert.deepEqual(calls, ["build:web", sandbox, rise, ...registration])
})

test("cf stops before building if TMPDIR points into public assets", async (t) => {
  const assets = readWorker("rise").assets.directory
  if (mkdirSync(assets, { recursive: true })) t.after(() => rmdirSync(assets))
  using nested = mkdtempDisposableSync(join(assets, "test-"))
  using outside = mkdtempDisposableSync(join(tmpdir(), "rise-link-"))
  const link = join(outside.path, "alias")
  symlinkSync(resolve(nested.path), link, "junction")

  for (const path of [assets, link]) {
    await t.test(path === assets ? "asset root" : "link to a subdirectory", async (t) => {
      useTempDir(t, path)
      const run = t.mock.fn()
      await assert.rejects(deploy({ args: ["--cf"], env: {}, settings, run }), /TMPDIR/)
      assert.equal(run.mock.callCount(), 0)
    })
  }
})

test("cf accepts comments and trailing commas, but rejects malformed JSONC", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "rise-config-"))
  const file = join(directory.path, rise)
  writeFileSync(file, '{ // Worker settings\n "name": "rise", "vars": {"TEST": "configured",}, }')
  assert.equal(readWorker("rise", directory.path).vars.TEST, "configured")
  writeFileSync(file, '{ "name": "rise", "vars": }')
  assert.throws(() => readWorker("rise", directory.path))
})

for (const [worker, output] of [
  ["rise-sandbox", record(undefined, "rise-sandbox", null)],
  ["rise-sandbox", record([], "other")],
  ["rise-sandbox", '{"type":"build"}'],
  ["rise", record([deployedTarget], "rise", null)],
]) {
  test(`cf stops if a successful process did not confirm ${worker}: ${output}`, async (t) => {
    const calls = telegram(t, "")
    const result = deploy({
      args: ["--cf", "--webhook"],
      settings,
      env: {},
      run(command, flags, { env }) {
        if (command === "npm") return
        const name = flags[2]
        calls.push(name)
        if (env.WRANGLER_OUTPUT_FILE_PATH) {
          const ok = record(name === "rise" ? [deployedTarget] : [], name)
          writeFileSync(env.WRANGLER_OUTPUT_FILE_PATH, name === worker ? output : ok)
        }
      },
    })
    await assert.rejects(result, new RegExp(worker))
    assert.deepEqual(calls, worker === "rise-sandbox" ? ["rise-sandbox"] : ["rise-sandbox", "rise"])
  })
}

test("cf selects the private sandbox and public app from the shared Worker configs", () => {
  const privateWorker = cfConfig({ mode: "rise-sandbox" }).worker
  assert.equal(privateWorker.name, "rise-sandbox")
  assert.equal(privateWorker.workersDev, false)
  assert.equal(privateWorker.previewUrls, false)
  assert.equal(privateWorker.domains, undefined)
  assert.deepEqual(privateWorker.env, {})
  assert.deepEqual(privateWorker.exports.CodemodeSandbox, {
    type: "durable-object",
    storage: "sqlite",
  })
  const app = cfConfig({ mode: "rise" }).worker
  assert.equal(app.name, "rise")
  assert.deepEqual(
    app.domains,
    source.routes?.map((route) => route.pattern),
  )
  assert.equal(app.workersDev, source.workers_dev)
  if (!host) assert.equal(app.workersDev, true)
  assert.equal(app.previewUrls, false)
  assert.equal(app.env.CODEMODE_SANDBOX.worker, privateWorker.name)
  assert.equal(app.env.CODEMODE_SANDBOX.exportName, "CodemodeSandbox")
  assert.equal(app.env.CHATS.exportName, "ChatSession")
  assert.equal(app.env.ACCESS.exportName, "ChatAccess")
  assert.equal(app.env.AI.type, "ai")
  assert.deepEqual(app.assets.runWorkerFirst, ["/api/*", "/telegram/*"])
  assert.throws(() => cfConfig({ mode: "unknown" }), /--mode/)
})

for (const cli of ["cf", "wrangler"]) {
  const args = cli === "cf" ? ["--cf", "--webhook"] : ["--webhook"]
  const steps = cli === "cf" ? ["build:web", sandbox, rise] : [sandbox, rise]
  test(`${cli}: dry-runs both Workers without contacting Telegram even with --webhook`, async (t) => {
    const { calls, result } = deployment(t, [...args, "--dry-run"])
    await result
    assert.deepEqual(calls, steps)
  })

  for (const [index, step] of steps.entries()) {
    test(`${cli}: stops before registration if ${step} fails`, async (t) => {
      const { calls, result } = deployment(t, args, step)
      await assert.rejects(result, /Deployment failed/)
      assert.deepEqual(calls, steps.slice(0, index + 1))
    })
  }

  test(`${cli}: --webhook registers the Rise URL only after both deployments succeed`, async (t) => {
    const { calls, result } = deployment(t, args)
    await result
    assert.deepEqual(calls, [...steps, ...registration])
  })
}
