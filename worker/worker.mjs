import { isUtf8 } from "node:buffer"
import { channel } from "node:diagnostics_channel"
import { constants } from "node:fs"
import { lstat, open, opendir, readFile, writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

const tools = ["read", "grep", "write"]
const maxBytes = 64 * 1024
const maxOutput = 16000
const truncated = "\n[truncated]"

export function settings(env, supportedTools = tools) {
  const url = new URL(env.RISE_URL)
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error("Set RISE_URL to the HTTPS origin of Rise")
  }
  const name = env.RISE_NAME ?? "mac-mini"
  const allowed = (env.RISE_TOOLS ?? "read,grep").split(",").map((tool) => tool.trim())
  const capacity = Number(env.RISE_CAPACITY ?? 1)
  if (!name.trim() || name.length > 64 || allowed.some((tool) => !supportedTools.includes(tool))) {
    throw new Error("Invalid RISE_NAME or RISE_TOOLS")
  }
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8) {
    throw new Error("RISE_CAPACITY must be an integer from 1 to 8")
  }
  return { origin: url.origin, name, tools: [...new Set(allowed)], capacity }
}

export async function enroll(
  origin,
  state = "/home/node/.rise-credential",
  secret = "/run/secrets/registration-token",
) {
  try {
    const saved = JSON.parse(await readFile(state, "utf8"))
    if (saved.origin !== origin || typeof saved.credential !== "string" || !saved.credential) {
      throw new Error("Invalid credential or different Rise origin")
    }
    return saved.credential
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const token = (await readFile(secret, "utf8")).trim()
  const response = await fetch(`${origin}/api/worker/register`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error("Registration failed")
  const { id, credential } = await response.json()
  if (!id || typeof credential !== "string" || !credential) throw new Error("Invalid registration")
  await writeFile(state, JSON.stringify({ origin, id, credential }), { flag: "wx", mode: 0o600 })
  return credential
}

export class ToolError extends Error {}
export class UnknownWrite extends Error {}

function safeName(name) {
  return (
    name &&
    !name.startsWith(".") &&
    !/[\\:\p{Cc}]/u.test(name) &&
    !/(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|id_rsa|id_ed25519|id_ecdsa)(?:$|[._-])|\.(?:pem|key|p12|pfx)$/i.test(
      name,
    )
  )
}

// In the Linux container, anchor every lookup to an open directory, even if
// the host renames it. Never follow a symlink, including the final component.
async function directory(path, visit) {
  const dir = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    return await visit(process.platform === "linux" ? `/proc/self/fd/${dir.fd}` : path)
  } finally {
    await dir.close()
  }
}

async function textFile(path, stat, signal) {
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return null
  signal.throwIfAborted()
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const actual = await file.stat()
    if (
      !actual.isFile() ||
      actual.dev !== stat.dev ||
      actual.ino !== stat.ino ||
      actual.nlink !== 1
    )
      return null
    const buffer = Buffer.alloc(stat.size)
    const { bytesRead } = await file.read(buffer)
    if (bytesRead !== buffer.length || buffer.includes(0) || !isUtf8(buffer)) return null
    return buffer.toString("utf8")
  } finally {
    await file.close()
  }
}

async function grep(path, name, query, signal) {
  if (typeof query !== "string" || !query || query.length > 256 || /[\r\n]/.test(query)) {
    throw new ToolError("Expected a single-line literal query of 1–256 characters")
  }
  let entries = 1000
  let bytes = 4 * 1024 * 1024
  let output = ""
  async function search(path, name, depth) {
    signal.throwIfAborted()
    const stat = await lstat(path)
    if (stat.isDirectory()) {
      if (depth >= 16) return false
      return directory(path, async (dir) => {
        for await (const entry of await opendir(dir)) {
          if (--entries < 0) return false
          const label = name === "." ? entry.name : `${name}/${entry.name}`
          if (!safeName(entry.name) || label.length > 512) continue
          if (!(await search(`${dir}/${entry.name}`, label, depth + 1))) return false
        }
        return true
      })
    }
    if (stat.isFile() && stat.size <= maxBytes) {
      bytes -= stat.size
      if (bytes < 0) return false
      const text = await textFile(path, stat, signal)
      if (text !== null) {
        for (const [index, line] of text.split(/\r?\n/).entries()) {
          if (!line.includes(query)) continue
          output += `${name}:${index + 1}:${line}\n`
          if (output.length > maxOutput) return false
        }
      }
    }
    return true
  }
  return (await search(path, name, 0)) ? output : output + truncated
}

export async function execute(root, allowed, tool, args, signal) {
  if (!tools.includes(tool) || !allowed.includes(tool)) throw new ToolError("Tool not allowed")
  const path = args?.path
  if (typeof path !== "string" || path.length > 512) throw new ToolError("Invalid path")
  const parts = tool === "grep" && path === "." ? [] : path.split("/")
  if (parts.length > 16 || !parts.every(safeName)) throw new ToolError("Invalid path")
  const leaf = parts.pop()
  async function descend(parent, index) {
    signal.throwIfAborted()
    return directory(parent, async (dir) => {
      if (index < parts.length) return descend(`${dir}/${parts[index]}`, index + 1)
      const target = leaf ? `${dir}/${leaf}` : `${dir}/.`
      if (tool === "grep") return grep(target, path, args.query, signal)
      if (tool === "read") {
        const text = await textFile(target, await lstat(target), signal)
        if (text === null) throw new ToolError("Expected a regular UTF-8 file up to 64 KiB")
        return text
      }
      if (
        typeof args.content !== "string" ||
        args.content.includes("\0") ||
        Buffer.byteLength(args.content) > maxBytes
      ) {
        throw new ToolError("Expected text up to 64 KiB")
      }
      signal.throwIfAborted()
      const file = await open(target, "wx", 0o600)
      try {
        try {
          await file.writeFile(args.content)
        } finally {
          await file.close()
        }
      } catch {
        // Exclusive creation already succeeded. The file may be incomplete.
        throw new UnknownWrite()
      }
      return `Created ${path}`
    })
  }
  const output = await descend(root, 0)
  return output.length > maxOutput
    ? output.slice(0, maxOutput - truncated.length) + truncated
    : output
}

// Node's WebSocket error event can hide the HTTP status and network error.
const headers = channel("undici:request:headers")
const errors = channel("undici:request:error")

export async function session(config, credential, root = "/workspace") {
  const { origin, name, tools, capacity } = config
  const socket = new WebSocket(`${origin.replace(/^http/, "ws")}/api/worker/connect`, {
    headers: { Authorization: `Bearer ${credential}` },
  })
  const jobs = new Map()
  const closed = Promise.withResolvers()
  let ready = false
  let lastPong = 0
  function send(message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }
  let phase = "WebSocket upgrade"
  let failure
  function observe({ request, response, error }) {
    if (
      request.origin !== origin ||
      request.path !== "/api/worker/connect" ||
      request.upgrade !== "websocket"
    )
      return
    // Never log headers, response bodies, server-supplied reasons or raw errors.
    if (response && response.statusCode !== 101) failure = `HTTP ${response.statusCode}`
    if (error && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code)) failure = error.code
  }
  headers.subscribe(observe)
  errors.subscribe(observe)
  function stopObserving() {
    headers.unsubscribe(observe)
    errors.unsubscribe(observe)
  }
  const handshake = setTimeout(() => closed.resolve("handshake timeout"), 10000)
  const heartbeat = setInterval(() => {
    if (Date.now() - lastPong >= 40000) closed.resolve("heartbeat timeout")
    else send({ type: "ping" })
  }, 20000)
  socket.onopen = () => {
    stopObserving()
    phase = "waiting for ready"
    send({ type: "hello", name, tools, capacity, perChat: config.perChat })
  }
  socket.onerror = () => closed.resolve(failure ?? "WebSocket error")
  socket.onclose = (event) => closed.resolve(`WebSocket close ${event.code}`)
  socket.onmessage = ({ data }) => {
    if (typeof data !== "string" || data.length > 500000) return closed.resolve("invalid frame")
    let message
    try {
      message = JSON.parse(data)
    } catch {
      return closed.resolve("invalid JSON")
    }
    if (message?.type === "ready" && !ready) {
      clearTimeout(handshake)
      ready = true
      phase = "active session"
      lastPong = Date.now()
      console.log("Worker connected")
      return
    }
    if (!ready) return closed.resolve("expected ready")
    if (message?.type === "pong") {
      lastPong = Date.now()
      return
    }
    if (message?.type !== "job" && message?.type !== "cancel") return
    const { id, lease, tool, args, deadline } = message
    if (typeof id !== "string" || typeof lease !== "string" || !id || !lease) return
    if (message.type === "cancel") {
      const job = jobs.get(id)
      if (job?.lease === lease) job.controller.abort()
      return
    }
    if (jobs.has(id)) return
    const result = { type: "result", id, lease }
    const remaining = Number.isSafeInteger(deadline) ? deadline - Date.now() : 0
    if (jobs.size >= capacity || remaining <= 0) {
      send({ ...result, ok: false, output: "Worker busy or deadline expired" })
      return
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.min(remaining, 15000)),
    ])
    const task = (
      config.execute ? config.execute(message, signal) : execute(root, tools, tool, args, signal)
    )
      .then((output) => {
        if (!signal.aborted) send({ ...result, ok: true, output })
      })
      .catch((error) => {
        if (signal.aborted) return
        if (error instanceof UnknownWrite)
          return send({ ...result, ok: false, unknown: true, output: "Tool outcome unknown" })
        const output = error instanceof ToolError ? error.message : "File operation failed"
        send({ ...result, ok: false, output })
      })
      .finally(() => jobs.delete(id))
    jobs.set(id, { lease, controller, task })
  }
  const reason = await closed.promise
  stopObserving()
  console.warn(`Worker disconnected (${phase}): ${reason}`)
  clearTimeout(handshake)
  clearInterval(heartbeat)
  socket.onmessage = null
  socket.close()
  for (const job of jobs.values()) job.controller.abort()
  await Promise.allSettled(Array.from(jobs.values(), (job) => job.task))
  return ready
}

export async function connect(config, credential) {
  let backoff = 1000
  while (true) {
    if (await session(config, credential)) backoff = 1000
    console.log(`Retrying in ${backoff / 1000}s`)
    await delay(backoff)
    backoff = Math.min(backoff * 2, 30000)
  }
}

if (import.meta.main) {
  try {
    const config = settings(process.env)
    await connect(config, await enroll(config.origin))
  } catch {
    console.error("Worker startup failed. Check configuration, permissions and enrollment.")
    process.exitCode = 1
  }
}
