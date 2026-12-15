export type Target = { chatId: number; messageId: number; threadId?: number }

export function reply(target: Target, text: string) {
  return {
    method: "sendMessage",
    chat_id: target.chatId,
    text: Array.from(text).slice(0, 4096).join(""),
    reply_parameters: { message_id: target.messageId, allow_sending_without_reply: true },
    message_thread_id: target.threadId,
    link_preview_options: { is_disabled: true },
  }
}

export async function deliver(token: string, target: Target, text: string) {
  const { method, ...body } = reply(target, text)
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
    redirect: "error",
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error("Telegram delivery failed")
}
