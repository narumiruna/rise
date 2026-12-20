import { DurableObject } from "cloudflare:workers"
import { fileTools, type WorkerAction, type WorkerSettings } from "@narumitw/rise-contracts"
import { json } from "../admin/json"
import { digest } from "../admin/sessions"
import { type Call, Jobs, unavailable } from "./jobs"

type Pool = WorkerSettings["pools"][number]
type WorkerRow = {
  id: string
  pool: string
  name: string
  tools: string
  capacity: number
  lastSeen: number | null
}
type Session = { id: string; connection: string; ready: boolean; perChat?: boolean }
type Action = Exclude<WorkerAction, { action: "grant" }>

function secret(prefix: string) {
  return `${prefix}_${crypto.randomUUID()}${crypto.randomUUID()}`
}

export class ToolBroker extends DurableObject {
  #jobs: Jobs

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const { sql } = ctx.storage
    sql.exec("CREATE TABLE IF NOT EXISTS pools (name TEXT PRIMARY KEY, description TEXT NOT NULL)")
    sql.exec(
      "CREATE TABLE IF NOT EXISTS tickets (hash TEXT PRIMARY KEY, pool TEXT NOT NULL, expires INTEGER NOT NULL)",
    )
    sql.exec(`CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, pool TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '', tools TEXT NOT NULL DEFAULT '[]', capacity INTEGER NOT NULL DEFAULT 0,
      lastSeen INTEGER, connection TEXT)`)
    this.#jobs = new Jobs(ctx.storage, (id) => this.#socket(id))
  }

  #socket(id: string) {
    return this.ctx
      .getWebSockets(id)
      .find((ws) => ws.readyState === WebSocket.OPEN && ws.deserializeAttachment()?.ready)
  }

  hasPool(pool: string) {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM pools WHERE name = ?", pool).toArray().length === 1
    )
  }

  #workers(pool?: string): WorkerSettings["workers"] {
    this.#jobs.expire()
    const rows = this.ctx.storage.sql
      .exec<WorkerRow>(
        `SELECT id,pool,name,tools,capacity,lastSeen FROM workers ${pool ? "WHERE pool = ?" : ""} ORDER BY name,id`,
        ...(pool ? [pool] : []),
      )
      .toArray()
    return rows.map((row) => ({
      ...row,
      tools: JSON.parse(row.tools),
      active: this.#jobs.active(row.id),
      online: row.lastSeen !== null && Date.now() - row.lastSeen < 60_000 && !!this.#socket(row.id),
    }))
  }

  async settings(action?: Action): Promise<Omit<WorkerSettings, "grants"> | number> {
    const { sql } = this.ctx.storage
    let registration: WorkerSettings["registration"]
    if (action !== undefined) {
      if (action.action === "revoke") {
        if (
          typeof action.id !== "string" ||
          !sql.exec("DELETE FROM workers WHERE id = ?", action.id).rowsWritten
        )
          return 400
        this.#jobs.disconnect(action.id)
        for (const ws of this.ctx.getWebSockets(action.id)) ws.close(4003, "Revoked")
      } else {
        const { pool } = action
        if (typeof pool !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(pool)) return 400
        if (action.action === "create") {
          if (typeof action.description !== "string" || action.description.length > 200) return 400
          if (this.hasPool(pool)) return 409
          sql.exec("INSERT INTO pools VALUES (?,?)", pool, action.description.trim())
        } else if (action.action === "deletePool") {
          if (sql.exec("SELECT 1 FROM workers WHERE pool = ? LIMIT 1", pool).toArray().length)
            return 409
          if (!sql.exec("DELETE FROM pools WHERE name = ?", pool).rowsWritten) return 400
          sql.exec("DELETE FROM tickets WHERE pool = ?", pool)
        } else if (action.action === "enroll") {
          const token = secret("rise_reg")
          const hash = await digest(token)
          if (pool === "default") sql.exec("INSERT OR IGNORE INTO pools VALUES ('default','')")
          if (!this.hasPool(pool)) return 400
          const expiresAt = Date.now() + 15 * 60_000
          sql.exec("DELETE FROM tickets WHERE expires <= ?", Date.now())
          sql.exec("INSERT INTO tickets VALUES (?,?,?)", hash, pool, expiresAt)
          registration = { token, expiresAt }
        } else return 400
      }
    }
    return {
      pools: sql.exec<Pool>("SELECT * FROM pools ORDER BY name").toArray(),
      workers: this.#workers(),
      jobs: this.#jobs.recent(),
      registration,
    }
  }

  override async fetch(request: Request) {
    const { pathname } = new URL(request.url)
    const token = request.headers.get("Authorization")?.match(/^Bearer (\S{1,160})$/)?.[1]
    if (!token) return new Response(null, { status: 401 })
    const { sql } = this.ctx.storage
    const hash = await digest(token)
    if (pathname === "/api/worker/register" && request.method === "POST") {
      const credential = secret("rise_worker")
      const key = await digest(credential)
      const id = crypto.randomUUID()
      const issued = this.ctx.storage.transactionSync(() => {
        const ticket = sql
          .exec<{ pool: string }>(
            "DELETE FROM tickets WHERE hash = ? AND expires > ? RETURNING pool",
            hash,
            Date.now(),
          )
          .toArray()[0]
        if (!ticket) return false
        sql.exec("INSERT INTO workers(id,hash,pool) VALUES (?,?,?)", id, key, ticket.pool)
        return true
      })
      return issued ? json({ id, credential }) : new Response(null, { status: 401 })
    }
    if (
      pathname !== "/api/worker/connect" ||
      request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket"
    )
      return new Response(null, { status: 400 })
    const row = sql.exec<{ id: string }>("SELECT id FROM workers WHERE hash = ?", hash).toArray()[0]
    if (!row) return new Response(null, { status: 401 })
    const { id } = row
    const connection = crypto.randomUUID()
    this.#jobs.disconnect(id)
    for (const ws of this.ctx.getWebSockets(id)) ws.close(4001, "Replaced")
    sql.exec("UPDATE workers SET connection = ? WHERE id = ?", connection, id)
    const [client, server] = Object.values(new WebSocketPair())
    this.ctx.acceptWebSocket(server, [id])
    server.serializeAttachment({ id, connection, ready: false } satisfies Session)
    return new Response(null, { status: 101, webSocket: client })
  }

  override webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    const { sql } = this.ctx.storage
    const session: Session = ws.deserializeAttachment()
    const { id, connection } = session
    if (
      typeof data !== "string" ||
      data.length > 100_000 ||
      !sql.exec("SELECT 1 FROM workers WHERE id = ? AND connection = ?", id, connection).toArray()
        .length
    )
      return ws.close(1008, "Invalid session")
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(data)
    } catch {
      return ws.close(1008, "Invalid message")
    }
    if (!session.ready) {
      const { name, tools, capacity } = msg ?? {}
      if (
        msg?.type !== "hello" ||
        typeof name !== "string" ||
        !name.trim() ||
        name.length > 64 ||
        !Array.isArray(tools) ||
        !tools.length ||
        tools.length > fileTools.length ||
        !tools.every((t) => fileTools.includes(t)) ||
        new Set(tools).size !== tools.length ||
        typeof capacity !== "number" ||
        !Number.isInteger(capacity) ||
        capacity < 1 ||
        capacity > 8
      )
        return ws.close(1008, "Invalid capabilities")
      sql.exec(
        "UPDATE workers SET name=?,tools=?,capacity=?,lastSeen=? WHERE id=?",
        name.trim(),
        JSON.stringify(tools),
        capacity,
        Date.now(),
        id,
      )
      ws.serializeAttachment({ ...session, ready: true, perChat: msg.perChat === true })
      return ws.send(JSON.stringify({ type: "ready" }))
    }
    if (msg?.type === "ping") ws.send(JSON.stringify({ type: "pong" }))
    else if (msg?.type === "result") this.#jobs.result(id, msg)
    else return ws.close(1008, "Unknown message")
    sql.exec("UPDATE workers SET lastSeen=? WHERE id=?", Date.now(), id)
  }

  override webSocketClose(ws: WebSocket) {
    const { id, connection }: Session = ws.deserializeAttachment()
    if (
      this.ctx.storage.sql.exec(
        "UPDATE workers SET connection=NULL WHERE id=? AND connection=?",
        id,
        connection,
      ).rowsWritten
    )
      this.#jobs.disconnect(id)
  }

  override webSocketError(ws: WebSocket) {
    this.webSocketClose(ws)
  }

  invalidate(chatId: number, revision: number) {
    this.#jobs.invalidate(chatId, revision)
  }

  cancel(chatId: number, updateId: number) {
    this.#jobs.cancel(chatId, updateId)
  }

  override async alarm() {
    this.#jobs.expire()
    await this.#jobs.scheduleExpiry()
  }

  async run(call: Call) {
    const { chatId, model, tool, pool } = call
    if (!(await this.env.ACCESS.getByName("admin").canRun(chatId, model, tool, pool)))
      return unavailable
    const worker = this.#workers(pool).find(
      (w) => w.online && w.tools.includes(tool) && w.active < w.capacity,
    )
    // Derive a stable workspace key without sending the Telegram chat ID to the worker.
    const workspace =
      worker &&
      (this.#socket(worker.id)?.deserializeAttachment()?.perChat ||
        worker.tools.includes("bash") ||
        worker.tools.includes("edit"))
        ? this.env.CHATS.idFromName(`workspace:${worker.id}:${chatId}`).toString()
        : undefined
    const result = this.#jobs.assign(call, worker?.id, workspace)
    // Also expire the stored lease if the waiting invocation is interrupted.
    await this.#jobs.scheduleExpiry()
    return result
  }
}
