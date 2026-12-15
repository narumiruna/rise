import { DurableObject } from "cloudflare:workers"

import type { AgentModel, Change, Chat } from "@narumitw/rise-contracts"
import { defaultModel } from "../agent/models"

export class ChatAccess extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)",
    )
  }

  model() {
    return this.ctx.storage.kv.get<AgentModel>("agent-model") ?? defaultModel
  }

  setModel(model: AgentModel) {
    this.ctx.storage.kv.put("agent-model", model)
  }

  modelForChat(id: number) {
    return this.allowed(id) ? this.model() : null
  }

  allowed(id: number) {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM chats WHERE id = ? AND paused = 0", id).toArray()
        .length > 0
    )
  }

  list(): Chat[] {
    return this.ctx.storage.sql
      .exec<{ id: number; paused: number }>("SELECT id, paused FROM chats ORDER BY id")
      .toArray()
      .map(({ id, paused }) => ({ id, paused: Boolean(paused) }))
  }

  change({ id, action }: Change) {
    const sql = this.ctx.storage.sql
    if (action === "approve") sql.exec("INSERT OR IGNORE INTO chats (id) VALUES (?)", id)
    else if (action === "revoke") sql.exec("DELETE FROM chats WHERE id = ?", id)
    else sql.exec("UPDATE chats SET paused = ? WHERE id = ?", Number(action === "pause"), id)
    return this.list()
  }
}
