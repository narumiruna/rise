import { Button, Flex, Heading, Text, Theme } from "@radix-ui/themes"
import { useState } from "react"
import { createRoot } from "react-dom/client"
import type { Change, Chat } from "../../../src/contracts"
import "@radix-ui/themes/styles.css"
import "./garden.css"
import { BrandIcon } from "./brand-icon"
import { ChatAccess } from "./chat-access"
import { SessionScreen } from "./session-screen"
import "./styles.css"

function App() {
  const [session, setSession] = useState<{ token: string; chats: Chat[] }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [status, setStatus] = useState("")

  async function request(token: string, change?: Change) {
    setBusy(true)
    setError("")
    setStatus("")
    try {
      const response = await fetch("/api/chats", {
        method: change ? "POST" : "GET",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: change && JSON.stringify(change),
        redirect: "error",
      })
      if (response.status === 401) {
        setSession(undefined)
        setError("管理金鑰無效，請重新登入。")
        return false
      }
      if (!response.ok) throw new Error()
      setSession({ token, chats: await response.json() })
      if (change) setStatus(`已更新聊天室 ${change.id} 的權限。`)
      return true
    } catch {
      setError("無法連線到管理服務，請稍後再試。")
      return false
    } finally {
      setBusy(false)
    }
  }

  if (!session) return <SessionScreen busy={busy} error={error} onSignIn={request} />
  return (
    <main className="admin-shell" aria-busy={busy}>
      <Flex asChild align="center" justify="between" gap="3" wrap="wrap">
        <header>
          <Flex align="center" gap="3">
            <BrandIcon />
            <Heading as="h1" size="5">
              Rise 聊天室管理
            </Heading>
          </Flex>
          <Button
            type="button"
            variant="soft"
            disabled={busy}
            onClick={() => {
              setSession(undefined)
              setError("")
              setStatus("")
            }}
          >
            登出
          </Button>
        </header>
      </Flex>
      {error && (
        <Text as="p" role="alert" color="red">
          {error}
        </Text>
      )}
      <Text as="p" role="status" size="2" color="green">
        {status}
      </Text>
      <ChatAccess
        busy={busy}
        chats={session.chats}
        onChange={(change) => request(session.token, change)}
      />
    </main>
  )
}

const root = document.getElementById("root")
if (root)
  createRoot(root).render(
    <Theme appearance="light" accentColor="teal" grayColor="sand" radius="small">
      <App />
    </Theme>,
  )
