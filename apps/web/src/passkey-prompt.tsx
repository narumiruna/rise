import { ArrowRightIcon, Cross1Icon } from "@radix-ui/react-icons"
import { Button, Heading, IconButton, Text } from "@radix-ui/themes"
import { useEffect, useState } from "react"
import { auth } from "./auth"
import { useMessage } from "./i18n"
import { PasskeyIcon } from "./security-icons"
import "./passkey-prompt.css"

export function PasskeyPrompt({
  initial,
  onShown,
  onExpired,
  onSettings,
}: {
  initial: boolean
  onShown(): void
  onExpired(): void
  onSettings(): void
}) {
  const t = useMessage()
  // Keep the displayed prompt until dismissal or navigation, even after acknowledgement.
  const [visible, setVisible] = useState(initial)
  useEffect(() => {
    if (!visible) return
    function acknowledge() {
      if (document.hidden) return
      document.removeEventListener("visibilitychange", acknowledge)
      onShown()
      void auth("prompt", {}).catch((err) => {
        if (err instanceof Response && err.status === 401) onExpired()
      })
    }
    document.addEventListener("visibilitychange", acknowledge)
    acknowledge()
    return () => document.removeEventListener("visibilitychange", acknowledge)
  }, [visible, onShown, onExpired])

  if (!visible) return null
  return (
    <section className="passkey-prompt">
      <span className="passkey-glyph">
        <PasskeyIcon />
      </span>
      <div>
        <Heading as="h2" size="3">
          {t("prompt.title")}
        </Heading>
        <Text as="p" size="2">
          {t("prompt.description")}
        </Text>
      </div>
      <Button type="button" variant="outline" onClick={onSettings}>
        {t("prompt.settings")} <ArrowRightIcon aria-hidden />
      </Button>
      <IconButton
        type="button"
        variant="ghost"
        aria-label={t("prompt.dismiss")}
        onClick={() => {
          setVisible(false)
          document.getElementById("access-id-input")?.focus()
        }}
      >
        <Cross1Icon aria-hidden />
      </IconButton>
    </section>
  )
}
