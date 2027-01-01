import { Workspace } from "@cloudflare/computer"
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { createModels } from "@earendil-works/pi-ai/models"
import { createRegistry, Harness } from "@earendil-works/pi-durable"
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { checkout, localGit } from "../src/agent/git-client.ts"
import { defaultModel } from "../src/agent/models.ts"
import { directoryFor, Repositories, stage, workspacePath } from "../src/agent/repositories.ts"
import { selectStore, workspaceTools } from "../src/agent/workspace.ts"
import { ChatAccess as Access, ChatSession as Session } from "../src/index.ts"

export { default } from "../src/index.ts"

export class ChatAccess extends Access {
  holdGitCheck(id, phase) {
    this.holdChat = id
    this.holdPhase = phase
  }

  jobStatus(id, model, servers, requireGit) {
    const status = super.jobStatus(id, model, servers, requireGit)
    if (!requireGit || status !== "ready" || id !== this.holdChat) return status
    return this.env.CHATS.getByName(String(id))
      .atGitCheck(this.holdPhase)
      .then(async (waiting) => {
        if (waiting) {
          this.holdChat = undefined
          await fetch("https://gate.test/")
        }
        return status
      })
  }

  legacyReapprove(id) {
    this.ctx.storage.sql.exec("DELETE FROM chats WHERE id = ?", id)
    this.seedApproval(id, false)
  }

  seedApproval(id, paused) {
    this.ctx.storage.sql.exec("INSERT INTO chats (id, paused) VALUES (?, ?)", id, Number(paused))
  }
}

async function open(storage) {
  const harness = await Harness.open(
    await openDurableObjectSqliteStorage(storage),
    { models: createModels(), registry: createRegistry() },
    context,
  )
  return harness.root(context, {
    agent: { model: defaultModel, tools: [], instructions: "No tools" },
  })
}

export class ChatSession extends Session {
  async enableBackgroundSummary() {
    const root = await open(this.ctx.storage)
    await root.configure(
      {
        compaction: { reserveTokens: 1024, backgroundTokens: 16384, keepRecentTokens: 1 },
      },
      context,
    )
  }

  drained() {
    return this.ctx.storage.sql.exec("SELECT 1 FROM telegram_inbox LIMIT 1").toArray().length === 0
  }

  queuedGit() {
    return this.ctx.storage.sql
      .exec("SELECT payload FROM telegram_inbox ORDER BY id")
      .toArray()
      .map(({ payload }) => {
        const input = JSON.parse(payload)
        return [Object.hasOwn(input, "git"), input.model.gitRevision ?? null]
      })
  }

  queueLegacy(input) {
    this.ctx.storage.sql.exec(
      "INSERT INTO telegram_inbox (payload) VALUES (?)",
      JSON.stringify(input),
    )
  }

  gitState() {
    const { storage } = this.ctx
    const fs = new Workspace({ storage }).provider()
    const repos = storage.sql.exec("SELECT * FROM git_repos ORDER BY root").toArray()
    return {
      repos,
      phase: storage.kv.get("git-job")?.phase,
      staging: fs.readdirSync("/").filter((name) => name.startsWith("git-stage-")),
    }
  }

  seedGit(input, request, phase) {
    const { storage } = this.ctx
    const fs = new Workspace({ storage }).provider()
    const root = directoryFor(JSON.stringify([defaultModel.provider, null, 0]))
    fs.mkdirSync(`${root}/empty`, { recursive: true })
    const { id } = storage.sql
      .exec(
        "INSERT INTO telegram_inbox (payload) VALUES (?) RETURNING id",
        JSON.stringify({ ...input, git: true }),
      )
      .one()
    const job = { id, request, phase }
    if (phase === "downloading") {
      fs.mkdirSync(stage(id))
      fs.writeFileSync(`${stage(id)}/partial`, "incomplete")
    } else if (phase === "published") {
      job.analysis = false
      const repo = storage.sql
        .exec("SELECT * FROM git_repos WHERE root = ?", workspacePath(root, request.dir))
        .one()
      job.repo = { ...request, ...repo, branch: "main" }
    }
    storage.kv.put("git-job", job)
  }

  shortenCloneDeadline() {
    // Only accelerate the expected two-minute timer. A different deadline
    // leaves the held transfer pending and fails the delivery assertion.
    const timeout = AbortSignal.timeout
    AbortSignal.timeout = (ms) => {
      if (ms !== 120_000) return timeout.call(AbortSignal, ms)
      AbortSignal.timeout = timeout
      return AbortSignal.timeout(1000)
    }
  }

  async checkoutStats(request, oid) {
    const workspace = new Workspace({ storage: this.ctx.storage })
    const fs = workspace.provider()
    const dir = stage(0)
    const stats = { rootReads: 0, packedReads: 0, files: null }
    const guard = new AbortController()
    const list = fs.readdirSync.bind(fs)
    fs.readdirSync = (path, options) => {
      if (path === dir) stats.rootReads++
      return list(path, options)
    }
    // Computer looks for a loose object before each packed object read.
    if (oid) {
      const loose = `${dir}/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`
      const read = fs.readFileSync.bind(fs)
      fs.readFileSync = (path, options) => {
        if (path === loose && !fs.existsSync(path) && ++stats.packedReads > 2) guard.abort()
        return read(path, options)
      }
    }
    try {
      const result = await checkout(workspace, dir, {
        request,
        permitted: async () => true,
        capacity: 1024 ** 3,
        signal: AbortSignal.any([guard.signal, AbortSignal.timeout(120_000)]),
      })
      stats.files = result.files
      stats.changes = await localGit(workspace, dir).status({ dir })
    } catch (err) {
      stats.error = err.message
    } finally {
      await workspace.fs.rm(dir, { recursive: true, force: true })
    }
    return stats
  }

  async grepStats(query) {
    const repos = new Repositories(this.ctx.storage)
    const job = {
      destination: JSON.stringify([defaultModel.provider, null, 0]),
      permitted: async () => true,
    }
    const tool = workspaceTools(repos, () => job).find((item) => item.name === "grep")
    const fs = repos.workspace.fs
    const grep = fs.grep.bind(fs)
    let peak = 0
    let active = 0
    fs.grep = async (pattern, dir, options) => {
      active += options.limit
      peak = Math.max(peak, active)
      try {
        // Fail before collecting a page that could exceed Worker memory.
        if (active > 2) throw new Error("Too many rows in flight")
        return await grep(pattern, dir, options)
      } finally {
        active -= options.limit
      }
    }
    const search = () => tool.execute({ query }, { callId: "test" }, {})
    const results = await Promise.all([search(), search()])
    return { peak, failed: results.map((r) => r.isError === true) }
  }

  stagedFiles() {
    const { storage } = this.ctx
    const job = storage.kv.get("git-job")
    if (job?.phase !== "downloading") return []
    const fs = new Workspace({ storage }).provider()
    const root = stage(job.id)
    return fs.existsSync(root) ? fs.readdirSync(root).filter((name) => name !== ".git") : []
  }

  async atGitCheck(phase) {
    const { storage } = this.ctx
    if (storage.kv.get("git-job")?.phase !== phase) return false
    if (phase === "downloading") return this.stagedFiles().length > 0
    const root = await open(storage)
    return root.commit(
      async (tx) => (await tx.doc(CodemodeStoreDoc, root.id)).values.writes === 1,
      context,
    )
  }

  interruptGit() {
    this.ctx.abort("Interrupted Git turn")
  }

  async failManagedWrite() {
    const repos = new Repositories(this.ctx.storage)
    const dir = directoryFor(JSON.stringify([defaultModel.provider, null, 0]))
    const fs = repos.workspace.provider()
    fs.writeFileSync = () => {
      throw new Error("Simulated write failure")
    }
    await repos.write(dir, "/workspace/demo/file-5", new TextEncoder().encode("else"))
  }

  async statusReads(checkoutTime) {
    const workspace = new Workspace({ storage: this.ctx.storage })
    const fs = workspace.provider()
    const dir = this.ctx.storage.sql.exec("SELECT root FROM git_repos").one().root
    const stat = fs.lstatSync.bind(fs)
    const file = `${dir}/file-5`
    const { ino, mtimeMs } = stat(file)
    if (checkoutTime !== undefined) {
      // Model an equal-length replacement in the same checkout millisecond.
      fs.lstatSync = (path) => {
        const item = stat(path)
        if (path === file) item.mtimeMs = item.ctimeMs = checkoutTime
        return item
      }
    }
    const read = fs.readFileSync.bind(fs)
    const reads = []
    fs.readFileSync = (path, options) => {
      if (!path.startsWith(`${dir}/.git/`)) reads.push(path.slice(dir.length + 1))
      return read(path, options)
    }
    const changes = await localGit(workspace, dir).status({ dir })
    return JSON.stringify({ reads, changes, ino, mtimeMs })
  }

  async seedUntracked(count) {
    const repos = new Repositories(this.ctx.storage)
    const home = directoryFor(JSON.stringify([defaultModel.provider, null, 0]))
    for (let i = 0; i < count; i++) {
      await repos.write(home, `/workspace/demo/${i}.tmp`, new Uint8Array([65]))
    }
  }

  captureGit() {
    const { sql, kv } = this.ctx.storage
    const job = kv.get("git-job")
    const row = sql.exec("SELECT * FROM telegram_inbox WHERE id = ?", job.id).one()
    return JSON.stringify({ job, row })
  }

  restoreAnalysis(snapshot) {
    // Simulate a stop after Pi committed its answer, before the alarm saved it.
    const { sql, kv } = this.ctx.storage
    const { job, row } = JSON.parse(snapshot)
    sql.exec("INSERT INTO telegram_inbox (id,payload) VALUES (?,?)", row.id, row.payload)
    kv.put("git-job", job)
  }

  setGitUsage(bytes) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO git_repos VALUES ('/other/account', 'fixture', ?, 1)",
      bytes,
    )
  }

  async queueReset(input) {
    input.model = await this.env.ACCESS.getByName("admin").modelForChat(input.target.chatId)
    const { storage } = this.ctx
    storage.sql.exec(
      "INSERT INTO telegram_inbox (payload) VALUES (NULL), (?)",
      JSON.stringify(input),
    )
    // Observe the requested deadline before workerd can clamp a past time
    // to its own clock. The first alarm processes the reset in one tick.
    const now = Date.now
    const tick = now() + 250
    Date.now = () => tick
    try {
      await this.alarm()
      return (await storage.getAlarm()) - tick
    } finally {
      Date.now = now
    }
  }

  async seed() {
    const { storage } = this.ctx
    const root = await open(storage)
    await root.commit(async (tx) => {
      const store = await tx.doc(CodemodeStoreDoc, root.id)
      store.values.owner = "unknown account"
    }, context)
    const { fs } = new Workspace({ storage })
    const home = `/rise-${encodeURIComponent(JSON.stringify([defaultModel.provider, null, 0]))}`
    await fs.mkdir(home)
    await fs.mkdir("/other")
    await fs.writeFile("/other/todo.md", "hidden")
    await fs.symlink("/other", `${home}/link`)
  }

  async switchAndStop() {
    const root = await open(this.ctx.storage)
    await root.reset(undefined, context)
    // Simulate a stop after the Pi transaction but before updating the queue marker.
    await selectStore(root, JSON.stringify(["other", null, 1]))
    await root.commit(async (tx) => {
      const store = await tx.doc(CodemodeStoreDoc, root.id)
      if (store.values.owner !== undefined) throw new Error("Previous store was not detached")
      store.values.owner = "B"
    }, context)
  }
}
