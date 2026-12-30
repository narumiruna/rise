import { ChatAccess as Access } from "./index.js"

export { ChatSession, default } from "./index.js"

export class ChatAccess extends Access {
  advance(seconds) {
    const now = Date.now
    Date.now = () => now() + seconds * 1000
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
