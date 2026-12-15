import { ArrowRightIcon, Cross1Icon } from "@radix-ui/react-icons"
import { Button, Heading, IconButton, Text } from "@radix-ui/themes"
import { useEffect, useState } from "react"
import { auth } from "./auth"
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
          下次登入不用再輸入管理金鑰
        </Heading>
        <Text as="p" size="2">
          建立通行金鑰，改用指紋、臉部辨識或 PIN 碼登入。
        </Text>
      </div>
      <Button type="button" variant="outline" onClick={onSettings}>
        前往安全設定 <ArrowRightIcon aria-hidden />
      </Button>
      <IconButton
        type="button"
        variant="ghost"
        aria-label="關閉通行金鑰提示"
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
