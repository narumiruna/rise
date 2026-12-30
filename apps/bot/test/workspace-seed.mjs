import { Workspace } from "@cloudflare/computer"
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { createModels } from "@earendil-works/pi-ai/models"
import { createRegistry, Harness } from "@earendil-works/pi-durable"
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { defaultModel } from "../src/agent/models.ts"
import { selectStore } from "../src/agent/workspace.ts"
import { ChatSession as Session } from "../src/index.ts"

export { ChatAccess, default } from "../src/index.ts"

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
  async queueReset(input) {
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
