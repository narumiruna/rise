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
  "我是 Rise。聊天室核准後，傳送文字就能收到回覆。",
  "群組中請 @我，或回覆我的訊息。",
  "/id 查看聊天室與使用者 ID",
  "/stats 查看本聊天室的訊息數",
  "/reset 將本聊天室的訊息數歸零",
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
  const send = (reply: string) => {
    // Telegram executes this method as the webhook response; no Bot API token is needed here.
    return {
      method: "sendMessage",
      chat_id: id,
      text: Array.from(reply).slice(0, 4096).join(""),
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
      message_thread_id: message.is_topic_message ? message.message_thread_id : undefined,
      link_preview_options: { is_disabled: true },
    }
  }

  if (command === "/id") return send(`chat_id=${id}\nuser_id=${message.from.id}`)
  if (command === "/start" || command === "/help") return send(help)
  if (!(await env.ACCESS.getByName("admin").allowed(id))) return

  const action = command === "/reset" ? "reset" : command === "/stats" ? "stats" : "message"
  const count = await env.CHATS.getByName(String(id)).record(update.update_id, action)
  if (count === null) return
  if (action === "reset") return send("已將這個聊天室的訊息數歸零。")
  if (action === "stats") return send(`目前共 ${count} 則訊息。`)
  return send(`第 ${count} 則：${text}`)
}
