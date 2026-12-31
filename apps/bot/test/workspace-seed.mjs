import { Workspace } from "@cloudflare/computer"
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { createModels } from "@earendil-works/pi-ai/models"
import { createRegistry, Harness } from "@earendil-works/pi-durable"
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { defaultModel } from "../src/agent/models.ts"
import { directoryFor, Repositories, stage, workspacePath } from "../src/agent/repositories.ts"
import { selectStore } from "../src/agent/workspace.ts"
import { ChatAccess as Access, ChatSession as Session } from "../src/index.ts"

export { default } from "../src/index.ts"

export class ChatAccess extends Access {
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

  async seedUntracked(count) {
    const repos = new Repositories(this.ctx.storage)
    const home = directoryFor(JSON.stringify([defaultModel.provider, null, 0]))
    for (let i = 0; i < count; i++) {
      await repos.write(home, `/workspace/demo/${i}.tmp`, new Uint8Array([65]))
    }
  }

  captureAnalysis() {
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
