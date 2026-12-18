import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { computer } from "../../../worker/computer.mjs"
import { workerEnv } from "../../../worker/environment.ts"
import { enroll, session, settings } from "../../../worker/worker.mjs"

export function toolCompletion({ role, content }) {
  if (role !== "user" || !content.startsWith("test-tool:")) return
  const name = content.split(":")[1]
  const args = {
    write: { path: "report.txt", content: "new file" },
    edit: { path: "report.txt", oldText: "new", newText: "edited" },
    bash: { command: "cat report.txt | tee note.txt" },
    read: { path: "note.txt" },
  }[name]
  const tool = {
    index: 0,
    id: "call_repeatable",
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }
  const first = {
    choices: [{ index: 0, delta: { role: "assistant", tool_calls: [tool] }, finish_reason: null }],
  }
  const last = { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
  return new Response(
    `data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  )
}

async function receive(socket, type) {
  const [event] = await once(socket, "message", { signal: AbortSignal.timeout(5000) })
  const value = JSON.parse(event.data)
  assert.equal(value.type, type)
  return value
}

export function registerWorkerTests({
  restart,
  runtime,
  admin,
  send,
  delivered,
  requests,
  deliveries,
  privateMarkers,
}) {
  const api = async (input, status = 200, token = "test-admin") => {
    const response = await runtime().dispatchFetch("https://rise.test/api/workers", {
      method: input ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: input && JSON.stringify(input),
    })
    assert.equal(response.status, status)
    return response.json()
  }
  const issue = async (pool) => {
    const { registration } = await api({ action: "enroll", pool })
    assert.ok(registration.expiresAt > Date.now())
    privateMarkers.push(registration.token)
    return registration.token
  }
  const register = async (token) =>
    runtime().dispatchFetch("https://rise.test/api/worker/register", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    })
  const grant = (chatId, tool, pool, status) => api({ action: "grant", chatId, tool, pool }, status)
  const broker = () =>
    runtime().unsafeGetDurableObjectStorage("rise", "ToolBroker", { name: "tools" })
  async function connect(t, pool, tools = ["read"], capacity = 1) {
    const { credential, id } = await (await register(await issue(pool))).json()
    privateMarkers.push(credential)
    const origin = (await runtime().ready).origin.replace(/^http/, "ws")
    const ws = new WebSocket(`${origin}/api/worker/connect`, {
      headers: { Authorization: `Bearer ${credential}` },
    })
    t.after(() => ws.close())
    await once(ws, "open", { signal: AbortSignal.timeout(5000) })
    const ready = receive(ws, "ready")
    ws.send(JSON.stringify({ type: "hello", name: "mac-mini", tools, capacity }))
    await ready
    return { ws, id, credential }
  }

  test("worker enrollment requires admin, binds a single-use token to one pool and expires", async () => {
    await restart("worker-registration")
    await api(undefined, 401, "wrong")
    await api({ action: "enroll", pool: "default" }, 401, "wrong")
    await api({ action: "create", pool: "../bad", description: "" }, 400)
    await api({ action: "enroll", pool: "missing" }, 400)
    assert.deepEqual((await api()).pools, [])
    const token = await issue("default")
    const responses = await Promise.all([register(token), register(token)])
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 401])
    const { credential, id } = await responses.find((r) => r.ok).json()
    const snapshot = await api()
    assert.equal(snapshot.workers[0].pool, "default")
    assert.equal(snapshot.workers[0].id, id)
    assert.equal(snapshot.workers[0].online, false)
    assert.ok(!JSON.stringify(snapshot).includes(credential))
    assert.equal(snapshot.registration, undefined)
    await api({ action: "create", pool: "home", description: "Mac mini" })
    await api({ action: "create", pool: "home", description: "" }, 409)
    const expired = await issue("home")
    const db = await broker()
    await db.exec("UPDATE tickets SET expires=0")
    assert.equal((await register(expired)).status, 401)
    await grant(310, "read", "home", 400)
    await admin(310, "approve")
    await grant(310, "exec", "home", 400)
    await grant(310, "read", "missing", 400)
    assert.deepEqual((await grant(310, "read", "home")).grants, [
      { chatId: 310, tool: "read", pool: "home" },
    ])
    await restart("worker-registration")
    assert.equal((await register(token)).status, 401)
    assert.equal((await api()).workers[0].id, id)
    assert.equal((await api()).grants[0].pool, "home")
    await admin(310, "revoke")
    await admin(310, "approve")
    assert.deepEqual((await api()).grants, [])
  })

  test("only unused pools can be deleted and their pending tokens cannot register again", async () => {
    await restart("worker-delete")
    const create = { action: "create", pool: "studio", description: "" }
    const remove = { action: "deletePool", pool: "studio" }
    const other = await issue("default")
    await api(remove, 400)
    await api(create)
    const pending = await issue("studio")
    await api(remove, 401, "wrong")
    await api({ ...remove, pool: null }, 400)
    await admin(317, "approve")
    await grant(317, "read", "studio")
    await api(remove, 409)
    assert.equal((await api()).grants[0].pool, "studio")
    await grant(317, "read", null)

    const { id } = await (await register(await issue("studio"))).json()
    await api(remove, 409)
    assert.equal((await api()).workers[0].id, id)
    assert.deepEqual((await api({ action: "revoke", id })).workers, [])
    assert.deepEqual((await api(remove)).pools, [{ name: "default", description: "" }])
    await api({ action: "enroll", pool: "studio" }, 400)
    await api(create)
    assert.equal((await register(pending)).status, 401)
    assert.equal((await register(other)).status, 200)
  })

  test("concurrent permission and pool changes cannot leave a grant for a deleted pool", async () => {
    await restart("worker-pool-grant")
    await admin(318, "approve")
    await issue("default")
    const { ACCESS } = await runtime().getBindings("rise")
    const access = ACCESS.getByName("admin")
    const [grant, deletion] = await Promise.all([
      access.workers({ action: "grant", chatId: 318, tool: "read", pool: "default" }),
      access.workers({ action: "deletePool", pool: "default" }),
    ])
    const { pools, grants } = await api()
    if (grant === 400) {
      assert.deepEqual(deletion.pools, [])
      assert.deepEqual(grants, [])
    } else {
      assert.equal(deletion, 409)
      assert.equal(pools[0].name, "default")
      assert.equal(grants[0].pool, "default")
    }
  })

  test("real worker reconnects to the same pool, returns a file to Pi and loses access on revocation", async (t) => {
    await restart("file-worker")
    const dir = await mkdtemp(join(tmpdir(), "rise-files-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const config = settings({ RISE_URL: (await runtime().ready).origin })
    const state = join(dir, "credential")
    const token = join(dir, "registration-token")
    await writeFile(token, await issue("default"))
    const credential = await enroll(config.origin, state, token)
    privateMarkers.push(credential)
    await rm(token)
    assert.equal(await enroll(config.origin, state, token), credential)
    await writeFile(join(dir, "note.txt"), "local match")
    const running = session(config, credential, dir)
    for (let i = 0; i < 100 && !(await api()).workers[0].online; i++) await wait(20)
    const worker = (await api()).workers[0]
    assert.ok(worker.online)
    assert.deepEqual(worker.tools, ["read", "grep"])
    assert.equal(worker.capacity, 1)
    assert.ok(worker.lastSeen)
    await admin(311, "approve")
    await send(311, 1, "no tools")
    await delivered(311, 1)
    assert.ok(!requests.at(-1).tools?.length)
    await grant(311, "read", "default")
    await send(311, 2, "test-tool:read")
    assert.equal((await delivered(311, 2)).text, "Pi says local match")
    const request = requests.at(-1)
    assert.deepEqual(
      request.tools.map((t) => t.function.name),
      ["read"],
    )
    assert.equal(request.messages.at(-1).role, "tool")
    assert.equal(request.messages.at(-1).tool_call_id, "call_repeatable")
    assert.equal((await api()).jobs[0].status, "succeeded")
    assert.ok(!JSON.stringify(await api()).includes("local match"))
    const resumed = session(config, credential, dir)
    assert.ok(await running)
    for (let i = 0; i < 100 && !(await api()).workers[0].online; i++) await wait(20)
    assert.equal((await api()).workers[0].id, worker.id)
    await send(311, 3, "test-tool:read")
    assert.equal((await delivered(311, 3)).text, "Pi says local match")
    await api({ action: "revoke", id: worker.id })
    assert.ok(await resumed)
    assert.deepEqual((await api()).workers, [])
    assert.equal(
      (
        await runtime().dispatchFetch("https://rise.test/api/worker/connect", {
          headers: { Upgrade: "websocket", Authorization: `Bearer ${credential}` },
        })
      ).status,
      401,
    )
    await grant(311, "read", null)
    await send(311, 4, "start clean")
    await delivered(311, 4)
    assert.ok(!JSON.stringify(requests.at(-1)).includes("local match"))
    assert.ok(!requests.at(-1).tools?.length)
  })

  test("a local Computer worker handles granted Pi tools and separates chats", async (t) => {
    await restart("worker-computer")
    const dir = await mkdtemp(join(tmpdir(), "rise-bridge-"))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const origin = (await runtime().ready).origin
    const envFile = join(dir, "worker.env")
    await writeFile(envFile, workerEnv(origin))
    const config = await computer(dir)
    const token = join(dir, "registration-token")
    await writeFile(token, await issue("default"))
    const credential = await enroll(config.origin, join(dir, ".rise-credential"), token)
    privateMarkers.push(credential)
    const running = session(config, credential)
    for (let i = 0; i < 100 && !(await api()).workers[0].online; i++) await wait(20)
    const worker = (await api()).workers[0]
    assert.ok(worker.online)
    assert.deepEqual(worker.tools, ["bash", "read", "write", "edit"])
    await admin(319, "approve")
    await admin(320, "approve")
    for (const tool of worker.tools) await grant(319, tool, "default")
    await grant(320, "read", "default")
    for (const [i, tool] of ["write", "edit", "bash", "read"].entries()) {
      await send(319, i + 1, `test-tool:${tool}`)
      const reply = await delivered(319, i + 1)
      assert.equal((await api()).jobs[0].status, "succeeded", reply.text)
      if (i >= 2) assert.equal(reply.text, "Pi says edited file")
    }
    await send(320, 1, "test-tool:read")
    assert.match((await delivered(320, 1)).text, /not found/)
    assert.deepEqual(
      requests.at(-1).tools.map((tool) => tool.function.name),
      ["read"],
    )
    await writeFile(
      envFile,
      `RISE_URL=${origin}\nRISE_NAME=reader\nRISE_TOOLS=read\nRISE_CAPACITY=2`,
    )
    const reader = session(await computer(dir), credential)
    assert.ok(await running)
    for (let i = 0; i < 100 && (await api()).workers[0].name !== "reader"; i++) await wait(20)
    const resumed = (await api()).workers[0]
    assert.equal(resumed.name, "reader")
    assert.deepEqual(resumed.tools, ["read"])
    assert.equal(resumed.capacity, 2)
    await send(319, 5, "test-tool:read")
    assert.equal((await delivered(319, 5)).text, "Pi says edited file")
    await send(319, 6, "test-tool:bash")
    assert.match((await delivered(319, 6)).text, /unavailable/)
    await api({ action: "revoke", id: worker.id })
    assert.ok(await reader)
  })

  test("broker checks exact pool, tool, free capacity and current lease before returning to the original chat", async (t) => {
    await restart("worker-routing")
    await api({ action: "create", pool: "compute", description: "" })
    const other = await connect(t, "compute")
    const home = await connect(t, "default")
    const unexpected = []
    other.ws.onmessage = (e) => unexpected.push(e.data)
    for (const id of [312, 313]) {
      await admin(id, "approve")
      await grant(id, "read", "default")
    }
    const assigned = receive(home.ws, "job")
    await send(312, 1, "test-tool:read")
    const job = await assigned
    assert.deepEqual(job.args, { path: "note.txt" })
    assert.equal((await api()).workers.find((w) => w.id === home.id).active, 1)
    const result = { type: "result", id: job.id, lease: job.lease, ok: true, output: "correct" }
    other.ws.send(JSON.stringify({ ...result, output: "wrong worker" }))
    home.ws.send(JSON.stringify({ ...result, lease: "stale", output: "stale" }))
    await send(313, 1, "test-tool:read")
    assert.match((await delivered(313, 1)).text, /unavailable/)
    assert.equal((await api()).jobs.find((j) => j.id === job.id).status, "running")
    home.ws.send(JSON.stringify(result))
    assert.equal((await delivered(312, 1)).text, "Pi says correct")
    await grant(313, "write", "default")
    await send(313, 2, "test-tool:write")
    assert.match((await delivered(313, 2)).text, /unavailable/)
    await api({ action: "revoke", id: home.id })
    await send(313, 3, "test-tool:read")
    assert.match((await delivered(313, 3)).text, /unavailable/)
    assert.deepEqual(unexpected, [])
  })

  test("a worker disconnect or partial write leaves an unknown outcome and no automatic replay", async (t) => {
    await restart("worker-writes")
    const mutating = ["write", "edit", "bash"]
    const { ws } = await connect(t, "default", mutating)
    await admin(315, "approve")
    for (const tool of mutating) await grant(315, tool, "default")
    const { ACCESS, BROKER } = await runtime().getBindings("rise")
    const access = ACCESS.getByName("admin")
    const stub = BROKER.getByName("tools")
    const model = await access.modelForChat(315)
    const call = {
      chatId: 315,
      updateId: 1,
      callId: "first",
      model,
      pool: "default",
      tool: "write",
      args: { path: "note.txt", content: "sample" },
    }
    assert.equal((await stub.run({ ...call, pool: "other" })).ok, false)
    assert.equal((await stub.run({ ...call, chatId: 316 })).ok, false)
    assert.equal((await api()).jobs.length, 0)
    const start = receive(ws, "job")
    const writing = stub.run(call)
    const { id, lease } = await start
    ws.send(
      JSON.stringify({ type: "result", id, lease, ok: false, unknown: true, output: "partial" }),
    )
    assert.match((await writing).output, /unknown/)
    assert.match((await stub.run(call)).output, /unknown/)
    for (const tool of mutating) {
      assert.match((await stub.run({ ...call, tool, callId: "again" })).output, /unknown/)
    }
    assert.equal((await api()).jobs.length, 1)
    const next = receive(ws, "job")
    const second = stub.run({ ...call, updateId: 2 })
    await next
    ws.close()
    assert.match((await second).output, /unknown/)
    await grant(315, "write", null)
    assert.equal((await stub.run({ ...call, updateId: 3 })).ok, false)
    const snapshot = await api()
    assert.equal(snapshot.jobs.length, 2)
    assert.ok(snapshot.jobs.every((job) => job.status === "unknown"))
  })

  test("reset, permission changes and lost write leases cancel pending calls and reject late results", async (t) => {
    await restart("worker-cancel")
    const { ws } = await connect(t, "default", ["read", "write"])
    await admin(314, "approve")
    await grant(314, "read", "default")
    await grant(314, "write", "default")
    for (const update of [1, 3, 4]) {
      const start = receive(ws, "job")
      await send(314, update, update === 4 ? "test-tool:write" : "test-tool:read")
      const job = await start
      const cancel = receive(ws, "cancel")
      if (update === 1) await send(314, 2, "/reset")
      if (update === 3) await grant(314, "read", null)
      if (update === 4) {
        await (await broker()).exec("UPDATE jobs SET deadline=0 WHERE id=?", job.id)
        await api()
      }
      assert.equal((await cancel).id, job.id)
      ws.send(
        JSON.stringify({
          type: "result",
          id: job.id,
          lease: job.lease,
          ok: true,
          output: "late result",
        }),
      )
      assert.equal((await api()).jobs[0].status, update === 4 ? "unknown" : "cancelled")
    }
    assert.match((await delivered(314, 4)).text, /unknown/)
    assert.equal((await api()).jobs.filter((j) => j.tool === "write").length, 1)
    assert.ok(
      !deliveries.some(
        (d) =>
          d.chat_id === 314 &&
          (d.reply_parameters.message_id === 1 || d.text.includes("late result")),
      ),
    )
  })
}
