// Loaded only in the time-window test, in its own Miniflare isolate.
import { ChatAccess as Access } from "./index.js"

export { ChatSession, default } from "./index.js"

const now = Date.now

export class ChatAccess extends Access {
  constructor(ctx, env) {
    Date.now = () => now() + Number(env.CLOCK_OFFSET_MS)
    super(ctx, env)
  }
}
