import type { Change, Chat } from "@narumitw/rise-contracts"
import { Badge, Button, Code, Flex, Heading, Text, TextField } from "@radix-ui/themes"
import { useRef, useState } from "react"
import "./chat-access.css"

export function ChatAccess({
  chats,
  busy,
  onChange,
}: {
  chats: Chat[]
  busy: boolean
  onChange(change: Change): Promise<boolean>
}) {
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState("")
  return (
    <section className="chat-access">
      <Heading as="h2" size="4" mb="2">
        聊天室權限
      </Heading>
      <div className="settings-section__body">
        <form
          method="post"
          onSubmit={async (event) => {
            event.preventDefault()
            const value = input.current?.value.trim() ?? ""
            const id = Number(value)
            const duplicate = chats.some((chat) => chat.id === id)
            if (!/^-?[1-9]\d*$/.test(value) || !Number.isSafeInteger(id) || duplicate) {
              setError(duplicate ? "此聊天室已在清單中。" : "請輸入有效的 Telegram 聊天室 ID。")
              input.current?.focus()
              return
            }
            if ((await onChange({ id, action: "approve" })) && input.current)
              input.current.value = ""
          }}
        >
          <Text as="p" id="access-id-hint" className="prose" size="2" color="gray">
            私聊傳送 /id，群組傳送 /id@你的機器人名稱，將回覆中的 chat_id 填入下方。群組 ID
            請保留負號。
          </Text>
          <Flex align="end" gap="2" wrap="wrap">
            <label htmlFor="access-id-input">
              聊天室 ID
              <TextField.Root
                id="access-id-input"
                ref={input}
                name="chatId"
                required
                autoComplete="off"
                spellCheck={false}
                readOnly={busy}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? "access-id-hint access-id-error" : "access-id-hint"}
                onChange={() => setError("")}
              />
            </label>
            <Button type="submit" disabled={busy}>
              核准聊天室
            </Button>
          </Flex>
          {error && (
            <Text as="p" id="access-id-error" role="alert" color="red" size="2">
              {error}
            </Text>
          )}
        </form>
        {!chats.length ? (
          <Text as="p" color="gray">
            尚未核准任何聊天室。
          </Text>
        ) : (
          <>
            <Text className="chat-access-hint" size="2">
              可左右捲動表格查看操作。
            </Text>
            <section
              className="chat-access-scroll"
              aria-labelledby="access-caption"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the table on narrow screens.
              tabIndex={0}
            >
              <table>
                <caption id="access-caption">已核准的聊天室（{chats.length}）</caption>
                <thead>
                  <tr>
                    <th scope="col">聊天室 ID</th>
                    <th scope="col">類型</th>
                    <th scope="col">狀態</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {chats.map(({ id, paused }) => (
                    <tr key={id}>
                      <th scope="row">
                        <Code variant="ghost" size="2">
                          {id}
                        </Code>
                      </th>
                      <td>{id > 0 ? "私聊" : "群組"}</td>
                      <td>
                        <Badge color={paused ? "gray" : "green"}>
                          {paused ? "已暫停" : "已啟用"}
                        </Badge>
                      </td>
                      <td>
                        <Flex gap="2" wrap="wrap">
                          <Button
                            type="button"
                            variant="soft"
                            disabled={busy}
                            aria-label={`${paused ? "恢復" : "暫停"} ${id}`}
                            onClick={() => onChange({ id, action: paused ? "resume" : "pause" })}
                          >
                            {paused ? "恢復" : "暫停"}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            color="red"
                            disabled={busy}
                            aria-label={`撤銷 ${id}`}
                            onClick={async () => {
                              if (await onChange({ id, action: "revoke" })) input.current?.focus()
                            }}
                          >
                            撤銷
                          </Button>
                        </Flex>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </>
        )}
      </div>
    </section>
  )
}
