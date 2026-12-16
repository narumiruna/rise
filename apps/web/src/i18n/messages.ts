import en from "./locales/en.json" with { type: "json" }
import ja from "./locales/ja.json" with { type: "json" }
import zhTW from "./locales/zh-TW.json" with { type: "json" }

export const messages = { en, ja, "zh-TW": zhTW }
export type MessageId = keyof typeof zhTW

export function message(id: MessageId) {
  return { id, defaultMessage: zhTW[id] }
}
