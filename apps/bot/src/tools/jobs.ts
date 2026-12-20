import { canModifyFiles, type FileTool, type WorkerSettings } from "@narumitw/rise-contracts"
import type { Snapshot } from "../agent/models"

export type Call = {
  chatId: number
  updateId: number
  callId: string
  tool: FileTool
  pool: string
  args: unknown
  model: Snapshot
}

type Summary = WorkerSettings["jobs"][number]
type Job = Summary & { lease: string; deadline: number }
type Result = { ok: boolean; output: string }
type Status = Summary["status"]
const day = 86_400_000
const leaseMs = 15_000
export const unavailable = { ok: false, output: "Tool unavailable. Do not retry this call." }

// Keep assignment metadata independently of the socket. File contents belong in
// the Pi transcript, not in a second, admin-readable job history.
export class Jobs {
  #waiting = new Map<string, (result: Result) => void>()

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly socket: (id: string) => WebSocket | undefined,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, chatId INTEGER NOT NULL, updateId INTEGER NOT NULL, callId TEXT NOT NULL,
      revision INTEGER NOT NULL, pool TEXT NOT NULL, tool TEXT NOT NULL, workerId TEXT,
      lease TEXT NOT NULL, createdAt INTEGER NOT NULL, deadline INTEGER NOT NULL, status TEXT NOT NULL,
      UNIQUE(chatId, updateId, callId))`)
    storage.sql.exec("CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, workerId)")
    storage.sql.exec("CREATE INDEX IF NOT EXISTS jobs_time ON jobs(createdAt)")
    storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS resets (chatId INTEGER, updateId INTEGER, at INTEGER, PRIMARY KEY(chatId, updateId))",
    )
  }

  recent() {
    return this.storage.sql
      .exec<Summary>(`SELECT id,chatId,pool,workerId,tool,status,createdAt
      FROM jobs ORDER BY createdAt DESC, rowid DESC LIMIT 30`)
      .toArray()
  }

  active(workerId: string) {
    return this.storage.sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM jobs WHERE status = 'running' AND workerId = ?",
        workerId,
      )
      .one().n
  }

  #stop(where: string, values: number[] | string[], status: "timeout" | "cancelled" | "failed") {
    const jobs = this.storage.sql
      .exec<Job>(`SELECT * FROM jobs WHERE status = 'running' AND ${where}`, ...values)
      .toArray()
    for (const job of jobs) {
      this.#finish(job, canModifyFiles(job.tool) ? "unknown" : status)
      if (job.workerId) {
        const socket = this.socket(job.workerId)
        try {
          socket?.send(JSON.stringify({ type: "cancel", id: job.id, lease: job.lease }))
        } catch {
          // Cancellation is best effort. A lost socket must not prevent the other leases expiring.
        }
      }
    }
  }

  async scheduleExpiry() {
    const { deadline } = this.storage.sql
      .exec<{ deadline: number | null }>(
        "SELECT MIN(deadline) AS deadline FROM jobs WHERE status = 'running'",
      )
      .one()
    if (deadline !== null) await this.storage.setAlarm(deadline)
  }

  expire() {
    this.#stop("deadline <= ?", [Date.now()], "timeout")
  }

  disconnect(id: string) {
    this.#stop("workerId = ?", [id], "failed")
  }

  invalidate(id: number, revision: number) {
    const key = `revision:${id}`
    if ((this.storage.kv.get<number>(key) ?? 0) >= revision) return
    this.storage.kv.put(key, revision)
    this.#stop("chatId = ? AND revision < ?", [id, revision], "cancelled")
  }

  cancel(id: number, update: number) {
    this.storage.sql.exec("INSERT OR REPLACE INTO resets VALUES (?,?,?)", id, update, Date.now())
    this.#stop("chatId = ? AND updateId = ?", [id, update], "cancelled")
  }

  async assign(call: Call, workerId?: string, workspace?: string): Promise<Result> {
    const { sql, kv } = this.storage
    const { chatId, updateId, callId, pool, tool, model } = call
    const now = Date.now()
    const revision = model.toolRevision ?? 0
    // A reset or grant change can race the authorization RPC.
    if (
      revision < (kv.get<number>(`revision:${chatId}`) ?? 0) ||
      sql.exec("SELECT 1 FROM resets WHERE chatId=? AND updateId=?", chatId, updateId).toArray()
        .length
    )
      return unavailable
    const existing = sql
      .exec<Job>(
        "SELECT * FROM jobs WHERE chatId=? AND updateId=? AND callId=?",
        chatId,
        updateId,
        callId,
      )
      .toArray()[0]
    if (existing) {
      // A replayed Pi task must never send a second assignment, even if the
      // first invocation died between the worker's write and Pi's commit.
      if (existing.status === "running" && !this.#waiting.has(existing.id))
        return this.#wait(existing)
      return this.#outcome(existing.status)
    }
    if (
      canModifyFiles(tool) &&
      sql
        .exec(
          "SELECT 1 FROM jobs WHERE chatId=? AND updateId=? AND status='unknown' LIMIT 1",
          chatId,
          updateId,
        )
        .toArray().length
    )
      return this.#outcome("unknown")
    sql.exec("DELETE FROM jobs WHERE createdAt < ?", now - day)
    sql.exec("DELETE FROM resets WHERE at < ?", now - day)
    const id = crypto.randomUUID()
    const lease = crypto.randomUUID()
    const deadline = now + leaseMs
    const socket = workerId && this.socket(workerId)
    const status = socket ? "running" : "unavailable"
    sql.exec(
      "INSERT INTO jobs VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      id,
      chatId,
      updateId,
      callId,
      revision,
      pool,
      tool,
      workerId ?? null,
      lease,
      now,
      deadline,
      status,
    )
    if (!socket || !workerId) return unavailable
    const job = {
      id,
      chatId,
      pool,
      tool,
      workerId,
      lease,
      deadline,
      createdAt: now,
      status,
    } satisfies Job
    try {
      socket.send(
        JSON.stringify({ type: "job", id, lease, tool, args: call.args, deadline, workspace }),
      )
    } catch {
      return this.#finish(job, canModifyFiles(tool) ? "unknown" : "failed")
    }
    return this.#wait(job)
  }

  #wait(job: Job) {
    return new Promise<Result>((resolve) => {
      const timer = setTimeout(() => this.expire(), Math.max(0, job.deadline - Date.now()))
      this.#waiting.set(job.id, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
    })
  }

  #outcome(status: Status): Result {
    if (status === "unavailable") return unavailable
    return {
      ok: false,
      output: `Tool status: ${status === "running" ? "unknown" : status}. Result unavailable. Do not repeat the action.`,
    }
  }

  #finish(job: Job, status: Status, output?: string) {
    this.storage.sql.exec("UPDATE jobs SET status = ? WHERE id = ?", status, job.id)
    const result =
      output === undefined ? this.#outcome(status) : { ok: status === "succeeded", output }
    this.#waiting.get(job.id)?.(result)
    this.#waiting.delete(job.id)
    return result
  }

  result(workerId: string, message: Record<string, unknown>) {
    const { id, lease, ok, output } = message
    if (
      typeof id !== "string" ||
      typeof lease !== "string" ||
      typeof ok !== "boolean" ||
      typeof output !== "string" ||
      output.length > 16000
    )
      return
    const job = this.storage.sql
      .exec<Job>(
        "SELECT * FROM jobs WHERE id = ? AND workerId = ? AND lease = ? AND status = 'running' AND deadline > ?",
        id,
        workerId,
        lease,
        Date.now(),
      )
      .toArray()[0]
    if (!job) return
    if (canModifyFiles(job.tool) && !ok && message.unknown === true) this.#finish(job, "unknown")
    else this.#finish(job, ok ? "succeeded" : "failed", output)
  }
}
