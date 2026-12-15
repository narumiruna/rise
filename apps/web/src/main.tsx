import type { AgentModel, AgentSettings, Change, Chat } from "@narumitw/rise-contracts"
import { Heading, Text, Theme } from "@radix-ui/themes"
import { useState } from "react"
import { createRoot } from "react-dom/client"
import "@radix-ui/themes/styles.css"
import "./garden.css"
import { AgentSettingsForm } from "./agent-settings"
import { ChatAccess } from "./chat-access"
import { SideNavigation, usePage } from "./navigation"
import { SessionScreen } from "./session-screen"
import "./styles.css"

type Session = { token: string; chats: Chat[]; agent: AgentSettings }

async function request<T>(token: string, path: string, change?: Change | AgentModel): Promise<T> {
  const response = await fetch(path, {
    method: !change ? "GET" : "provider" in change ? "PUT" : "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: change && JSON.stringify(change),
    redirect: "error",
  })
  if (!response.ok) throw response
  return response.json()
}

function App() {
  const { page, setPage } = usePage()
  const [session, setSession] = useState<Session>()
  const [noticePage, setNoticePage] = useState(page)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [status, setStatus] = useState("")

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setNoticePage(page)
    setError("")
    setStatus("")
    try {
      await action()
      return true
    } catch (err) {
      if (err instanceof Response && err.status === 401) {
        setSession(undefined)
        setError("管理金鑰無效，請重新登入。")
      } else if (err instanceof Response && err.status === 409) {
        setError("供應商尚未設定 API 金鑰，請設定後重新登入。")
      } else {
        setError("無法完成操作，請重新整理後再試。")
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  if (!session)
    return (
      <SessionScreen
        busy={busy}
        error={error}
        onSignIn={(token) =>
          run(async () => {
            const [chats, agent] = await Promise.all([
              request<Chat[]>(token, "/api/chats"),
              request<AgentSettings>(token, "/api/agent"),
            ])
            setSession({ token, chats, agent })
          })
        }
      />
    )

  return (
    <div className="admin-shell">
      <SideNavigation
        page={page}
        setPage={setPage}
        busy={busy}
        onSignOut={() => {
          setSession(undefined)
          setError("")
          setStatus("")
        }}
      />
      <main aria-busy={busy}>
        <Heading as="h1" id="page-heading" tabIndex={-1}>
          {page.title}
        </Heading>
        {noticePage === page && error && (
          <Text as="p" role="alert" color="red">
            {error}
          </Text>
        )}
        <Text as="p" role="status" size="2" color="green">
          {noticePage === page && status}
        </Text>
        <div hidden={page.id !== "Model Providers"}>
          <AgentSettingsForm
            settings={session.agent}
            busy={busy}
            onSave={(model) =>
              run(async () => {
                const agent = await request<AgentSettings>(session.token, "/api/agent", model)
                setSession({ ...session, agent })
                setStatus("已儲存 Pi Agent 設定。")
              })
            }
          />
        </div>
        <div hidden={page.id !== "Chats"}>
          <ChatAccess
            busy={busy}
            chats={session.chats}
            onChange={(change) =>
              run(async () => {
                const chats = await request<Chat[]>(session.token, "/api/chats", change)
                setSession({ ...session, chats })
                setStatus(`已更新聊天室 ${change.id} 的權限。`)
              })
            }
          />
        </div>
      </main>
    </div>
  )
}

const root = document.getElementById("root")
if (root)
  createRoot(root).render(
    <Theme appearance="light" accentColor="teal" grayColor="sand" radius="small">
      <App />
    </Theme>,
  )
