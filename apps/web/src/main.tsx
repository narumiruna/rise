import type { AgentSettings, Chat, ProviderLogin } from "@narumitw/rise-contracts"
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
const pollError = "無法取得授權狀態，將自動重試。"

async function request<T>(token: string, path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    redirect: "error",
    cache: "no-store",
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
    const { login } = agent
    if (!login || login.state === "failed") return
    const { id, provider } = login
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    async function poll() {
      try {
        const next = await request<ProviderLogin | null>(token, "/api/agent/login", { signal })
        if (signal.aborted) return
        const refreshed =
          next && next.state !== "failed" && next.id === id
            ? { ...agent, login: next }
            : await request<AgentSettings>(token, "/api/agent", { signal })
        if (signal.aborted) return
        setSession((current) => current && { ...current, agent: refreshed })
        if (page.id === "Model Providers") {
          setError((message) => (message === pollError ? "" : message))
          if (!refreshed.login || refreshed.login.state === "failed") {
            const item = refreshed.providers.find((p) => p.id === provider)
            setNoticePage(page)
            setStatus(
              item?.source === "oauth"
                ? `${item.name} 已完成授權。`
                : "授權已結束，尚未連線。請重新登入供應商。",
            )
          }
        }
      } catch (err) {
        if (signal.aborted) return
        if (err instanceof Response && err.status === 401) {
          setSession(undefined)
          setError("管理金鑰無效，請重新登入。")
          return
        }
        if (page.id === "Model Providers") {
          setNoticePage(page)
          setError(pollError)
        }
        timer = window.setTimeout(poll, 4000)
      }
    }
    timer = window.setTimeout(poll, login.state === "starting" ? 600 : 2500)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [session, busy, page])

  async function run(action: () => Promise<string | undefined>) {
    if (busy) return false
    setBusy(true)
    setNoticePage(page)
    setError("")
    setStatus("")
    try {
      setStatus((await action()) ?? "")
      return true
    } catch (err) {
      if (err instanceof Response && err.status === 401) {
        setSession(undefined)
        setError("管理金鑰無效，請重新登入。")
      } else if (err instanceof Response && err.status === 400 && page.id === "Model Providers") {
        setError("設定無效。請檢查供應商、端點、模型與推理等級。")
      } else if (err instanceof Response && err.status === 409 && page.id === "Model Providers") {
        setError("設定衝突。請確認連線狀態與允許清單，再試一次。")
      } else if (err instanceof Response && err.status === 502 && page.id === "Model Providers") {
        setError("無法探索模型。請確認端點與連線，或手動輸入模型 ID。")
      } else {
        setError("無法完成操作，請稍後再試。")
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
            return undefined
          })
        }
      />
    )

  const active = page.id === "Model Providers"
  const notice = (
        <div className={active ? "agent-notice" : undefined}>
          {noticePage === page && error && (
            <Text as="p" role="alert" color="red" highContrast>
              {error}
            </Text>
          )}
          <Text as="p" role="status" size="2" color="green" highContrast>
            {noticePage === page && !error && (busy ? "處理中…" : status)}
          </Text>
        </div>
  )
  const post = <T,>(path: string, body: unknown) =>
    request<T>(session.token, path, { method: "POST", body: JSON.stringify(body) })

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
      <main aria-busy={busy} className={active ? "settings-page" : undefined}>
        <Heading as="h1" id="page-heading" tabIndex={-1}>
          {page.title}
        </Heading>
        {!active && notice}
        <div hidden={!active}>
          <AgentSettingsForm
            settings={session.agent}
            notice={notice}
            active={active}
            busy={busy}
            onProvider={(action, message) =>
              run(async () => {
                const agent = await post<AgentSettings>("/api/agent/providers", action)
                setSession({ ...session, agent })
                return message
              })
            }
            onCheck={(provider) =>
              run(async () => {
                const { configured } = await post<{ configured: boolean }>(
                  "/api/agent/providers/check",
                  { id: provider.id },
                )
                if (!configured || provider.credentialUnreadable) {
                  const agent = await request<AgentSettings>(session.token, "/api/agent")
                  setSession({ ...session, agent })
                }
                return `${provider.name}：${configured ? "本機已設定" : "本機未設定或憑證無法使用"}。未驗證帳號權限或額度。`
              })
            }
            onDiscover={({ id, endpoint }, receive) =>
              run(async () => {
                const { modelIds } = await post<{ modelIds: string[] }>(
                  "/api/agent/providers/discover",
                  { id, endpoint },
                )
                receive(modelIds)
                return `找到 ${modelIds.length} 個模型。選取後請儲存供應商。`
              })
            }
            onSave={(policy) =>
              run(async () => {
                const agent = await request<AgentSettings>(session.token, "/api/agent", {
                  method: "PUT",
                  body: JSON.stringify(policy),
                })
                setSession({ ...session, agent })
                return "已儲存允許清單、Bot 模型與推理等級。"
              })
            }
          />
        </div>
        <div hidden={active}>
          <ChatAccess
            busy={busy}
            chats={session.chats}
            onChange={(change) =>
              run(async () => {
                const chats = await post<Chat[]>("/api/chats", change)
                setSession({ ...session, chats })
                return `已更新聊天室 ${change.id} 的權限。`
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
