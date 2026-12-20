import type { Change, Chat } from "@narumitw/rise-contracts"
import { Badge, Button, Code, Flex, Heading, Text, TextField } from "@radix-ui/themes"
import { useRef, useState } from "react"
import { ChatTools } from "./chat-tools"
import { type MessageId, useMessage } from "./i18n"
import "./chat-access.css"

export function ChatAccess({
  active,
  onExpired,
  chats,
  busy,
  onChange,
}: {
  active: boolean
  onExpired(): void
  chats: Chat[]
  busy: boolean
  onChange(change: Change): Promise<boolean>
}) {
  const t = useMessage()
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState<MessageId>()
  const [toolsChat, setToolsChat] = useState<number>()
  return (
    <section className="chat-access">
      <Heading as="h2" size="4" mb="2">
        {t("chats.title")}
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
              setError(duplicate ? "chats.duplicate" : "chats.invalidId")
              input.current?.focus()
              return
            }
            if ((await onChange({ id, action: "approve" })) && input.current)
              input.current.value = ""
          }}
        >
          <Text as="p" id="access-id-hint" className="prose" size="2" color="gray">
            {t("chats.hint")}
          </Text>
          <Flex align="end" gap="2" wrap="wrap">
            <label htmlFor="access-id-input">
              {t("chats.id")}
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
                onChange={() => setError(undefined)}
              />
            </label>
            <Button type="submit" disabled={busy}>
              {t("chats.approve")}
            </Button>
          </Flex>
          {error && (
            <Text as="p" id="access-id-error" role="alert" color="red" size="2">
              {t(error)}
            </Text>
          )}
        </form>
        {!chats.length ? (
          <Text as="p" color="gray">
            {t("chats.empty")}
          </Text>
        ) : (
          <>
            <Text className="chat-access-hint" size="2">
              {t("chats.scroll")}
            </Text>
            <section
              className="chat-access-scroll"
              aria-labelledby="access-caption"
              // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users need to scroll the table on narrow screens.
              tabIndex={0}
            >
              <table>
                <caption id="access-caption">
                  {t("chats.approvedCount", { count: chats.length })}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{t("chats.id")}</th>
                    <th scope="col">{t("chats.type")}</th>
                    <th scope="col">{t("chats.status")}</th>
                    <th scope="col">{t("chats.actions")}</th>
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
                      <td>{t(id > 0 ? "chats.private" : "chats.group")}</td>
                      <td>
                        <Badge color={paused ? "gray" : "green"}>
                          {t(paused ? "chats.paused" : "common.enabled")}
                        </Badge>
                      </td>
                      <td>
                        <Flex gap="2" wrap="wrap">
                          <Button
                            type="button"
                            variant="soft"
                            disabled={busy || paused}
                            aria-haspopup="dialog"
                            aria-label={t("tools.title", { id: String(id) })}
                            onClick={() => setToolsChat(id)}
                          >
                            {t("tools.label")}
                          </Button>
                          <Button
                            type="button"
                            variant="soft"
                            disabled={busy}
                            aria-label={t(paused ? "chats.resumeLabel" : "chats.pauseLabel", {
                              id: String(id),
                            })}
                            onClick={() => onChange({ id, action: paused ? "resume" : "pause" })}
                          >
                            {t(paused ? "chats.resume" : "chats.pause")}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            color="red"
                            disabled={busy}
                            aria-label={t("chats.revokeLabel", { id: String(id) })}
                            onClick={async () => {
                              if (await onChange({ id, action: "revoke" })) input.current?.focus()
                            }}
                          >
                            {t("chats.revoke")}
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
      {toolsChat !== undefined && (
        <ChatTools
          active={active}
          chatId={toolsChat}
          onExpired={onExpired}
          onClose={() => setToolsChat(undefined)}
        />
      )}
    </section>
  )
}
