import { reply, type Target } from "./delivery"

type Actor = { id: number; is_bot: boolean; username?: string }
type Message = {
  message_id: number
  chat: { id: number; type: string }
  from?: Actor
  text?: string
  reply_to_message?: { from?: Actor }
  is_topic_message?: boolean
  message_thread_id?: number
}
export type Update = { update_id: number; message?: Message }

const help = [
  "我是 Rise，由 Pi Agent 協助回答問題。核准後的訊息會儲存在此聊天室的對話紀錄，並交給管理員指定的 AI 服務處理。",
  "群組中請 @我，或回覆我的訊息。所有成員與話題共用對話和檔案。",
  "可請我在 /workspace 建立、搜尋和編輯文字檔，用 JavaScript 整理資料。不支援 Bash。檔案內容可能傳給 AI 服務，請勿存放機密。",
  "若管理員已啟用內建 Git 工具，提供公開 GitHub 專案的 HTTPS 網址即可請我複製預設分支的最新版本到 /workspace 的新目錄。可查看本機變更、diff、最新 commit 和分支，不能推送到 GitHub。停用後會保留已複製的檔案和本機修改。",
  "/id 查看聊天室與使用者 ID",
  "/stats 查看本聊天室的訊息數",
  "/reset 開始新對話並將訊息數歸零，保留檔案與腳本儲存的資料",
].join("\n")

// Adapted from Sumire's isBotAddressed and stripBotMention for text-only webhooks.
function addressedText(message: Message, username: string) {
  const text = message.text?.trim()
  if (!text) return
  const target = /^\/\w+@(\w+)/.exec(text)?.[1]
  if (target && target.toLowerCase() !== username.toLowerCase()) return
  const author = message.reply_to_message?.from
  const reply = author?.is_bot && author.username?.toLowerCase() === username.toLowerCase()
  const mention = new RegExp(`(?<!\\w)@${username}\\b`, "giu")
  if (message.chat.type !== "private" && !reply && !target && !mention.test(text)) return
  const prompt = target ? text.replace(/^\/(\w+)@\w+/, "/$1") : text
  return prompt.replace(mention, "").trim() || "/help"
}

export async function telegram(update: Update, username: string, env: Env) {
  const message = update?.message
  if (
    !Number.isSafeInteger(update?.update_id) ||
    !message?.from ||
    message.from.is_bot ||
    !Number.isSafeInteger(message.message_id) ||
    !Number.isSafeInteger(message.chat?.id) ||
    !message.chat.id ||
    !["private", "group", "supergroup"].includes(message.chat.type) ||
    typeof message.text !== "string"
  )
    return

  const text = addressedText(message, username)
  if (!text) return
  const id = message.chat.id
  const command = text.split(/\s+/, 1)[0].toLowerCase()
  const target: Target = {
    chatId: id,
    messageId: message.message_id,
    threadId: message.is_topic_message ? message.message_thread_id : undefined,
  }
  const send = (text: string) => reply(target, text)

  if (command === "/id") return send(`chat_id=${id}\nuser_id=${message.from.id}`)
  if (command === "/start" || command === "/help") return send(help)
  const model = await env.ACCESS.getByName("admin").modelForChat(id)
  if (!model) return

  const action = command === "/reset" ? "reset" : command === "/stats" ? "stats" : "message"
  if (action === "message" && !env.BOT_TOKEN) return send("管理員尚未設定機器人回覆憑證。")
  const count = await env.CHATS.getByName(String(id)).accept(
    { updateId: update.update_id, target, text, model },
    action,
  )
  if (count === null || action === "message") return
  if (action === "reset")
    return send("已開始新對話，訊息數已歸零。已保留 /workspace 檔案與腳本儲存的資料。")
  return send(`目前共 ${count} 則訊息。`)
}
