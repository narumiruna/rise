import { ChatAccess as Access } from "./index.js"

export { ChatSession, default } from "./index.js"

export class ChatAccess extends Access {
  advance(seconds) {
    const now = Date.now
    Date.now = () => now() + seconds * 1000
  }

  // Hold the dispatch check until the timed-out VM asks to settle its result.
  // Let dispatch resume first, while Pi has not yet cancelled the nested task.
  blockDispatch(serverOnly = false) {
    this.serverOnly = serverOnly
    this.waiting = Promise.withResolvers()
    this.phase = "ready"
  }

  permitted(...args) {
    const ok = super.permitted(...args)
    if (this.phase === "ready" && (!this.serverOnly || args[2]?.length)) {
      this.phase = "blocked"
      return this.waiting.promise.then(() => ok)
    }
    if (this.phase === "blocked") {
      this.phase = "released"
      this.waiting.resolve()
      return new Promise((resolve) => setTimeout(() => resolve(ok), 150))
    }
    return ok
  }

  released() {
    return this.phase === "released"
  }

  grantExpiry() {
    const [{ grant }] = this.ctx.storage.kv.get("mcp-servers")
    return this.ctx.storage.kv.get(grant.slot).expires
  }

  seedRestricted() {
    this.ctx.storage.kv.put("mcp-servers", [
      {
        id: "docs",
        endpoint: "https://docs.example.com/mcp",
        enabled: true,
        revision: crypto.randomUUID(),
        tools: ["lookup"],
        chatIds: [501],
      },
    ])
  }
}
