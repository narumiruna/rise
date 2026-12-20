import { type FileTool, fileTools } from "@narumitw/rise-contracts"
import { Button, Flex, Heading, Text } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { useMessage } from "./i18n"
import { useWorkers } from "./use-workers"

export function ChatTools({
  active,
  chatId,
  onExpired,
  onClose,
}: {
  active: boolean
  chatId: number
  onExpired(): void
  onClose(): void
}) {
  const t = useMessage()
  const dialog = useRef<HTMLDialogElement>(null)
  const { settings, busy, notice, run } = useWorkers(onExpired)
  const [draft, setDraft] = useState<Partial<Record<FileTool, string>>>({})
  useEffect(() => {
    if (active) dialog.current?.showModal()
    else dialog.current?.close()
  }, [active])

  return (
    <dialog
      ref={dialog}
      className="security-dialog chat-tools"
      aria-labelledby="tools-title"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault()
      }}
    >
      <Heading as="h1" size="5" id="tools-title">
        {t("tools.title", { id: String(chatId) })}
      </Heading>
      <Text as="p" mt="2">
        {t("tools.hint")}
      </Text>
      <Text as="p" mt="2">
        {t("tools.writeHint")}
      </Text>
      {settings && !settings.pools.length && (
        <Text as="p" mt="2">
          {t("tools.empty", { page: t("nav.workers") })}
        </Text>
      )}
      {settings &&
        fileTools.map((tool) => {
          const grant = settings.grants.find((item) => item.chatId === chatId && item.tool === tool)
          const label = `pool-${tool}`
          const saved = grant?.pool ?? ""
          const pool = draft[tool] ?? saved
          return (
            <form
              key={tool}
              action="/api/workers"
              method="post"
              aria-labelledby={label}
              onSubmit={(event) => {
                event.preventDefault()
                if (!busy && pool !== saved)
                  run({ action: "grant", chatId, tool, pool: pool || null })
              }}
            >
              <label id={label} htmlFor={tool}>
                {t(`tools.${tool}`)} <code>{tool}</code>
              </label>
              <Flex gap="2">
                <select
                  name="pool"
                  id={tool}
                  value={pool}
                  onChange={(event) => setDraft({ ...draft, [tool]: event.target.value })}
                  disabled={busy || !settings.pools.length}
                >
                  <option value="">{t("common.disabled")}</option>
                  {settings.pools.map(({ name }) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <Button type="submit" disabled={busy || pool === saved}>
                  {t("tools.save")}
                </Button>
              </Flex>
            </form>
          )
        })}
      <div className="admin-notice">{notice}</div>
      <Flex justify="end" mt="3">
        <Button
          type="button"
          variant="soft"
          disabled={busy}
          onClick={() => dialog.current?.close()}
        >
          {t("common.close")}
        </Button>
      </Flex>
    </dialog>
  )
}
