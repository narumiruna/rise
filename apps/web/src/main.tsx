import type { AgentSettings, Chat, CodexStatus } from "@narumitw/rise-contracts"
import { Heading, Text, Theme } from "@radix-ui/themes"
import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import "@radix-ui/themes/styles.css"
import "./garden.css"
import { AgentSettingsForm } from "./agent-settings"
import { ChatAccess } from "./chat-access"
import { SideNavigation, usePage } from "./navigation"
import { SessionScreen } from "./session-screen"
import "./styles.css"

type Session = { token: string; chats: Chat[]; agent: AgentSettings }

async function request<T>(token: string, path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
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

  useEffect(() => {
    if (!session || busy) return
    const { token, agent } = session
    if (agent.codex.state !== "pending" && agent.codex.state !== "starting") return
    const controller = new AbortController()
    const timer = window.setTimeout(
      async () => {
        try {
          const codex = await request<CodexStatus>(token, "/api/agent/codex", {
            signal: controller.signal,
          })
          if (!controller.signal.aborted) setSession({ ...session, agent: { ...agent, codex } })
        } catch (err) {
          if (controller.signal.aborted) return
          if (err instanceof Response && err.status === 401) {
            setSession(undefined)
            setError("管理金鑰無效，請重新登入。")
          } else {
            setNoticePage(page)
            setError("無法取得授權狀態，請重新整理後再試。")
          }
        }
      },
      agent.codex.state === "starting" ? 600 : 2500,
    )
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [session, busy, page])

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
        setError("供應商尚未完成授權。請重新整理後確認連線狀態。")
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
            onCodex={(method) =>
              run(async () => {
                const codex = await request<CodexStatus>(session.token, "/api/agent/codex", {
                  method,
                })
                setSession({ ...session, agent: { ...session.agent, codex } })
              })
            }
            onSave={(model) =>
              run(async () => {
                const agent = await request<AgentSettings>(session.token, "/api/agent", {
                  method: "PUT",
                  body: JSON.stringify(model),
                })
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
                const chats = await request<Chat[]>(session.token, "/api/chats", {
                  method: "POST",
                  body: JSON.stringify(change),
                })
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
