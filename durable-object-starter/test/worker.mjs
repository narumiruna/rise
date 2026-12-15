import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { unstable_dev } from "wrangler"

const directory = await mkdtemp(join(tmpdir(), "rise-test-"))
const vars = { ADMIN_TOKEN: "test-admin", WEBHOOK_SECRET: "test-webhook" }
let worker

async function start() {
  worker = await unstable_dev("src/index.ts", {
    config: "wrangler.jsonc",
    local: true,
    port: 0,
    persistTo: directory,
    vars,
    logLevel: "error",
    experimental: {
      disableExperimentalWarning: true,
      showInteractiveDevSession: false,
      watch: false,
    },
  })
}

before(start)
after(async () => {
  await worker?.stop()
  await rm(directory, { recursive: true, force: true })
})

function admin(change, token = vars.ADMIN_TOKEN) {
  return worker.fetch("/api/chats", {
    method: change ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: change && JSON.stringify(change),
  })
}

function webhook(payload, secret = vars.WEBHOOK_SECRET) {
  return worker.fetch("/telegram/RiseBot", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": secret, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  })
}

async function send(id, update, text, extra = {}) {
  const response = await webhook({
    update_id: update,
    message: {
      message_id: update,
      chat: { id, type: id > 0 ? "private" : "supergroup" },
      from: { id: 99, is_bot: false },
      text,
      ...extra,
    },
  })
  assert.equal(response.status, 200)
  const body = await response.text()
  if (!body) return null
  const reply = JSON.parse(body)
  assert.equal(reply.chat_id, id)
  assert.equal(reply.method, "sendMessage")
  assert.equal(reply.reply_parameters.message_id, update)
  return reply.text
}

test("serves the UI and separates webhook and admin authorization", async () => {
  assert.match(await (await worker.fetch("/")).text(), /聊天室管理/)
  assert.equal((await worker.fetch("/api/chats")).status, 401)
  assert.equal((await admin({ id: 1, action: "approve" }, vars.WEBHOOK_SECRET)).status, 401)
  assert.equal((await webhook({}, vars.ADMIN_TOKEN)).status, 403)
  assert.equal((await admin({ id: 0, action: "approve" })).status, 400)
  assert.equal((await admin({ id: 1, action: "other" })).status, 400)
  assert.deepEqual(await (await admin()).json(), [])
  assert.equal(await send(1, 1, "/id"), "chat_id=1\nuser_id=99")
  assert.match(await send(1, 2, "/start"), /Rise/)
  assert.equal(await send(1, 3, "hello"), null)
})

test("pause, resume and revoke affect only the specified chat", async () => {
  const id = 123
  let update = 0
  for (const action of ["approve", "pause", "resume", "revoke"]) {
    const result = await admin({ id, action })
    assert.deepEqual(
      await result.json(),
      action === "revoke" ? [] : [{ id, paused: action === "pause" }],
    )
    const enabled = action === "approve" || action === "resume"
    assert.equal(Boolean(await send(id, ++update, "hello")), enabled)
  }
})

test("groups require the correct mention, targeted command or reply; bots are ignored", async () => {
  const id = -1001234567890
  await admin({ id, action: "approve" })
  assert.equal(await send(id, 10, "hello"), null)
  assert.equal(await send(id, 11, "@risebot2 hello"), null)
  assert.equal(await send(id, 12, "/id@AnotherBot @risebot"), null)
  assert.equal(await send(id, 13, "@RiseBot hello", { from: { id: 1, is_bot: true } }), null)
  assert.equal(await send(id, 14, "@RISEBOT hello"), "第 1 則：hello")
  assert.equal(await send(id, 15, "/stats@RiseBot"), "目前共 1 則訊息。")
  assert.equal(
    await send(id, 16, "yes", {
      reply_to_message: { from: { id: 42, is_bot: true, username: "risebot" } },
    }),
    "第 2 則：yes",
  )
})

test("isolates sessions, deduplicates concurrent updates and persists across restarts", async () => {
  await admin({ id: 77, action: "approve" })
  await admin({ id: 88, action: "approve" })
  const replies = await Promise.all([send(77, 21, "hello"), send(77, 21, "hello")])
  assert.deepEqual(replies.filter(Boolean), ["第 1 則：hello"])
  assert.equal(await send(88, 22, "world"), "第 1 則：world")
  await worker.stop()
  await start()
  assert.equal(await send(77, 21, "hello"), null)
  assert.equal(await send(77, 23, "again"), "第 2 則：again")
  assert.match(await send(77, 24, "/reset"), /歸零/)
  assert.equal(await send(77, 25, "/stats"), "目前共 0 則訊息。")
  assert.equal(await send(88, 26, "/stats"), "目前共 1 則訊息。")
})
