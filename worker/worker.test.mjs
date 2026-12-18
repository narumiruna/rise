import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { createServer as createViteServer } from "vite"
import { enroll, execute, session, settings } from "./worker.mjs"

async function temporary(t) {
  const dir = await mkdtemp(`${tmpdir()}/rise-worker-`)
  t.after(() => rm(dir, { force: true, recursive: true }))
  return dir
}

const defaults = settings({ RISE_URL: "https://rise.example/" })
const signal = new AbortController().signal

test("settings default to read-only and reject insecure or invalid overrides", () => {
  assert.deepEqual(defaults, {
    origin: "https://rise.example",
    tools: ["read", "grep"],
    capacity: 1,
    name: "mac-mini",
  })
  for (const overrides of [
    { RISE_URL: "http://rise.example" },
    { RISE_URL: "https://user@rise.example" },
    { RISE_URL: "https://rise.example/path" },
    { RISE_CAPACITY: "0" },
    { RISE_CAPACITY: "9" },
    { RISE_CAPACITY: "1.5" },
    { RISE_NAME: "a".repeat(65) },
    { RISE_TOOLS: "read,exec" },
    { RISE_TOOLS: "" },
  ]) {
    assert.throws(() => settings({ RISE_URL: defaults.origin, ...overrides }))
  }
})

test("writes require local permission and create one new file in an existing directory", async (t) => {
  const root = await temporary(t)
  const args = { path: "sub/file", content: "text" }
  const { tools } = settings({ RISE_URL: defaults.origin, RISE_TOOLS: "write" })
  await assert.rejects(execute(root, tools, "write", args, signal))
  await mkdir(`${root}/sub`)
  await assert.rejects(execute(root, defaults.tools, "write", args, signal), /not allowed/)
  await assert.rejects(execute(root, tools, "read", args, signal), /not allowed/)
  await assert.rejects(execute(root, ["exec"], "exec", args, signal), /not allowed/)
  await assert.rejects(execute(root, tools, "write", args, AbortSignal.abort()), /aborted/)
  await execute(root, tools, "write", args, signal)
  await assert.rejects(execute(root, tools, "write", { ...args, content: "new" }, signal))
  assert.equal(await execute(root, defaults.tools, "read", args, signal), "text")
})

test("read, literal recursive grep and write stay inside the visible workspace", async (t) => {
  const dir = await temporary(t)
  const root = `${dir}/workspace`
  await mkdir(`${root}/sub`, { recursive: true })
  await writeFile(`${root}/sub/notes`, "axb\na.b")
  await writeFile(`${dir}/outside`, "a.b")
  await symlink(dir, `${root}/escape`)
  await symlink("../outside", `${root}/pointer`)
  await link(`${dir}/outside`, `${root}/alias`)
  for (const path of [".env", "credentials.json", "registration-token", "key.pem"]) {
    await writeFile(`${root}/${path}`, "a.b")
  }
  for (const path of [
    "escape/outside",
    "pointer",
    "alias",
    "../outside",
    "sub/../../outside",
    `${dir}/outside`,
    ".env",
    "credentials.json",
    "registration-token",
    "key.pem",
    "sub/../sub/notes",
    "sub\\notes",
  ]) {
    await assert.rejects(execute(root, defaults.tools, "read", { path }, signal), path)
  }
  for (const path of ["escape/new", "../new", ".config", "sub/../new", "pointer"]) {
    await assert.rejects(execute(root, ["write"], "write", { path, content: "new" }, signal), path)
  }
  assert.equal(
    await execute(root, defaults.tools, "grep", { path: ".", query: "a.b" }, signal),
    "sub/notes:2:a.b\n",
  )
  assert.equal(await readFile(`${dir}/outside`, "utf8"), "a.b")
})

test("tools bound text size, reject binary files and limit results", async (t) => {
  const root = await temporary(t)
  const args = { path: "large", content: "a".repeat(65537) }
  await assert.rejects(execute(root, ["write"], "write", args, signal))
  await writeFile(`${root}/large`, args.content)
  await writeFile(`${root}/binary`, "a\0b")
  await writeFile(`${root}/valid`, "a".repeat(65536))
  for (const path of ["large", "binary"]) {
    await assert.rejects(execute(root, defaults.tools, "read", { path }, signal))
  }
  for (const tool of defaults.tools) {
    const output = await execute(root, defaults.tools, tool, { path: "valid", query: "a" }, signal)
    assert.equal(output.length, 16000)
    assert.match(output, /\[truncated\]$/)
  }
})

test("one registration persists a private origin-bound credential across connections", {
  timeout: 5000,
}, async (t) => {
  const dir = await temporary(t)
  const secret = `${dir}/registration-token`
  const state = `${dir}/credential`
  await writeFile(secret, "one-time\n")
  const requests = []
  const server = createServer((request, response) => {
    requests.push([request.method, request.url, request.headers.authorization])
    response.end(JSON.stringify({ id: "worker", credential: "persistent" }))
  })
  server.on("upgrade", (request, socket) => {
    requests.push([request.method, request.url, request.headers.authorization])
    // Complete a real WebSocket handshake, acknowledge hello, then interrupt it.
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64")
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    socket.once("data", () => {
      const ready = '{"type":"ready"}'
      socket.end(Buffer.concat([Buffer.from([0x81, ready.length]), Buffer.from(ready)]))
    })
  })
  server.listen(0, "127.0.0.1")
  t.after(() => server.close())
  await once(server, "listening")
  const config = settings({ RISE_URL: `http://127.0.0.1:${server.address().port}` })
  for (let i = 0; i < 2; i++) {
    const credential = await enroll(config.origin, state, secret)
    assert.equal(await session(config, credential, dir), true)
    await rm(secret, { force: true })
  }
  await assert.rejects(enroll(defaults.origin, state, secret), /different Rise origin/)
  assert.equal((await stat(state)).mode & 0o777, 0o600)
  assert.deepEqual(requests, [
    ["POST", "/api/worker/register", "Bearer one-time"],
    ["GET", "/api/worker/connect", "Bearer persistent"],
    ["GET", "/api/worker/connect", "Bearer persistent"],
  ])
})

test("failed WebSocket upgrades report status or network code without secrets", {
  timeout: 5000,
}, async (t) => {
  const warnings = []
  t.mock.method(console, "warn", (line) => warnings.push(line))
  const server = createServer((req, res) => {
    res.writeHead(401, { "X-Private": req.headers.authorization })
    res.end("private body")
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const config = settings({ RISE_URL: `http://127.0.0.1:${server.address().port}` })
  assert.equal(await session(config, "private-credential"), false)
  await new Promise((resolve) => server.close(resolve))
  assert.equal(await session(config, "private-credential"), false)
  assert.deepEqual(warnings, [
    "Worker disconnected (WebSocket upgrade): HTTP 401",
    "Worker disconnected (WebSocket upgrade): ECONNREFUSED",
  ])
})

test("the connection log distinguishes rejected hello from timeouts and omits remote text", async (t) => {
  const warnings = []
  t.mock.method(console, "warn", (line) => warnings.push(line))
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] })
  const socket = { readyState: WebSocket.OPEN, close() {}, send() {} }
  t.mock.method(globalThis, "WebSocket", function MockWebSocket() {
    return socket
  })
  const rejected = session(defaults, "private-credential")
  socket.onopen()
  socket.onclose({ code: 1008, reason: "private-credential" })
  assert.equal(await rejected, false)
  const timeout = session(defaults, "private-credential")
  t.mock.timers.tick(10000)
  assert.equal(await timeout, false)
  const active = session(defaults, "private-credential")
  socket.onopen()
  socket.onmessage({ data: '{"type":"ready"}' })
  t.mock.timers.tick(40000)
  assert.equal(await active, true)
  assert.deepEqual(warnings, [
    "Worker disconnected (waiting for ready): WebSocket close 1008",
    "Worker disconnected (WebSocket upgrade): handshake timeout",
    "Worker disconnected (active session): heartbeat timeout",
  ])
})

test("a session enforces leases, deadlines, capacity and cancellation", {
  timeout: 3000,
}, async (t) => {
  const root = await temporary(t)
  await writeFile(`${root}/note`, "hello")
  const messages = []
  const done = Promise.withResolvers()
  const socket = {
    readyState: WebSocket.OPEN,
    close() {},
    send(data) {
      const message = JSON.parse(data)
      messages.push(message)
      if (message.id === "read") done.resolve(message)
    },
  }
  function MockWebSocket() {
    return socket
  }
  t.mock.method(globalThis, "WebSocket", MockWebSocket)
  const running = session(
    { ...defaults, capacity: 2, tools: ["read", "write"] },
    "persistent",
    root,
  )
  t.after(() => socket.onclose({ code: 1000 }))
  socket.onopen()
  const receive = (message) => socket.onmessage({ data: JSON.stringify(message) })
  receive({ type: "ready" })
  const write = {
    type: "job",
    id: "write",
    lease: "lease",
    tool: "write",
    args: { path: "new", content: "text" },
    deadline: Date.now() + 15000,
  }
  receive({ ...write, id: "expired", deadline: 1 })
  receive(write)
  receive({ ...write, id: "read", tool: "read", args: { path: "note" } })
  receive({ ...write, id: "busy" })
  receive({ type: "cancel", id: "write", lease: "lease" })
  receive({ type: "cancel", id: "read", lease: "stale" })
  assert.deepEqual(await done.promise, {
    type: "result",
    id: "read",
    lease: "lease",
    ok: true,
    output: "hello",
  })
  socket.onclose({ code: 1000 })
  await running
  assert.deepEqual(messages[0], {
    type: "hello",
    name: "mac-mini",
    tools: ["read", "write"],
    capacity: 2,
  })
  assert.deepEqual(
    messages.slice(1).map(({ id, ok }) => [id, ok]),
    [
      ["expired", false],
      ["busy", false],
      ["read", true],
    ],
  )
  await assert.rejects(stat(`${root}/new`), { code: "ENOENT" })
})

test("Compose builds the same workerd bridge and mounts state, not a host workspace", async (t) => {
  const vite = await createViteServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  const { compose } = await vite.ssrLoadModule("/worker/compose.ts")
  const yaml = compose()
  assert.match(yaml, /dockerfile_inline:/)
  assert.match(yaml, /CMD \["node", "computer.mjs", "\/home\/node"\]/)
  const dockerfile = yaml.replace(/^ {8}/gm, "")
  assert.ok(dockerfile.includes("storage=$${storage}"))
  for (const path of [
    "computer.mjs",
    "computer/config.capnp",
    "computer/workspace.mjs",
    "environment.ts",
    "worker.mjs",
  ]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8")
    assert.ok(
      dockerfile.includes(
        `COPY <<'RISE_FILE' ${path}\n${source.trimEnd().replaceAll("$", "$$$$")}\nRISE_FILE`,
      ),
      path,
    )
  }
  assert.match(yaml, /USER node/)
  assert.match(yaml, /read_only: true/)
  assert.match(yaml, /state:\/home\/node/)
  for (const file of ["worker.env", "registration-token"]) {
    assert.ok(yaml.includes(`target: /home/node/${file}`))
    assert.ok(yaml.includes(`file: ./${file}`))
  }
  assert.doesNotMatch(yaml, /type: bind|\.\/workspace|ports:|docker\.sock/)
})
