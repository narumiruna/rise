// Loaded only in the upgrade test's Miniflare manifest. The bundled Worker
// supplies the real Pi transcript; replace application metadata with the old
// SQLite and KV layout before restarting this same pair of Durable Objects.
import { ChatAccess as Access, ChatSession as Session } from "./index.js"

export { default } from "./index.js"

function clearMetadata(storage) {
  // This fixture downgrades provider/session metadata, not the separate admin schema.
  for (const [key] of [...storage.kv.list()]) if (key !== "admin-auth") storage.kv.delete(key)
}

export class ChatAccess extends Access {
  seed(model, grant) {
    const { storage } = this.ctx
    clearMetadata(storage)
    storage.sql.exec("DELETE FROM chats")
    storage.sql.exec("INSERT INTO chats (id, paused) VALUES (201, 0), (202, 1)")
    storage.kv.put("agent-model", model)
    storage.kv.put("codex-credential", grant)
  }

  corruptGitSettings() {
    this.ctx.storage.kv.put("git-settings", { enabled: "false", revision: 0 })
  }

  corruptAdminPolicy() {
    this.ctx.storage.kv.put("admin-auth", {})
  }

  misbindGrant() {
    const { kv } = this.ctx.storage
    kv.put("provider:kimi-coding-credential", kv.get("provider:openai-codex-credential"))
  }

  restoreLegacyGrant(grant) {
    this.ctx.storage.kv.put("codex-credential", grant)
  }

  grants() {
    const { kv } = this.ctx.storage
    const current = kv.get("provider:openai-codex-credential")
    // Return a snapshot rather than a Miniflare RPC proxy into this isolate.
    return JSON.stringify({
      legacy: kv.get("codex-credential") !== undefined,
      source: current?.source ?? null,
      iv: current?.iv && Array.from(current.iv),
    })
  }
}

export class ChatSession extends Session {
  seed(model) {
    const { storage } = this.ctx
    clearMetadata(storage)
    storage.kv.put("session", { count: 2, recent: [1, 2] })
    const job = {
      updateId: 2,
      target: { chatId: 201, messageId: 2 },
      text: "legacy queue",
      model,
    }
    // The next accepted update wakes the queue, without racing the restart.
    storage.sql.exec("INSERT INTO telegram_inbox (payload) VALUES (?)", JSON.stringify(job))
  }
}
