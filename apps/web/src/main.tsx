import type { AdminStatus, AgentSettings, Chat, ProviderLogin } from "@narumitw/rise-contracts"
import { Heading, Text, Theme } from "@radix-ui/themes"
import { useCallback, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import "@radix-ui/themes/styles.css"
import "./garden.css"
import { AgentSettingsForm } from "./agent-settings"
import {
  auth,
  authError,
  canRegister,
  type Dashboard,
  expired,
  post,
  request,
  shouldRefresh,
} from "./auth"
import { ChatAccess } from "./chat-access"
import { SideNavigation, securityPage, usePage } from "./navigation"
import { PasskeyPrompt } from "./passkey-prompt"
import { SecuritySettings } from "./security-settings"
import { SessionScreen, type SignedOut } from "./session-screen"
import "./styles.css"

const pollError = "無法取得授權狀態，將自動重試。"

function App() {
  const [screen, setScreen] = useState<Dashboard | SignedOut>({})
  // A late response can only change the screen that initiated the request.
  const transition = useCallback(
    (next: Dashboard | SignedOut) => {
      setScreen((current) => (current === screen ? next : current))
    },
    [screen],
  )
  return "access" in screen ? (
    <Admin initial={screen} onExit={transition} />
  ) : (
    <SessionScreen initial={screen} onSignIn={transition} />
  )
}

function Admin({ initial, onExit }: { initial: Dashboard; onExit(next: SignedOut): void }) {
  const { page, setPage } = usePage()
  const [access, setAccess] = useState(initial.access)
  const [chats, setChats] = useState(initial.chats)
  const [agent, setAgent] = useState(initial.agent)
  const [prompt, setPrompt] = useState(initial.access.session.showPrompt)
  const onShown = useCallback(() => setPrompt(false), [])
  const onExpired = useCallback(() => onExit({ message: expired }), [onExit])
  const [noticePage, setNoticePage] = useState(page)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [status, setStatus] = useState("")

  useEffect(() => {
    if (busy) return
    const { login } = agent
    if (!login || login.state === "failed") return
    const { id, provider } = login
    const controller = new AbortController()
    const { signal } = controller
    let timer: number
    async function poll() {
      try {
        const next = await request<ProviderLogin | null>("/api/agent/login", { signal })
        if (signal.aborted) return
        const refreshed =
          next && next.state !== "failed" && next.id === id
            ? { ...agent, login: next }
            : await request<AgentSettings>("/api/agent", { signal })
        if (signal.aborted) return
        setAgent(refreshed)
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
          onExpired()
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
  }, [agent, busy, page, onExpired])

  function applyAccess(next: AdminStatus, message?: string) {
    if (!next.session) {
      onExit({ status: next, message })
      return
    }
    if (next.hasPasskeys) setPrompt(false)
    setAccess({ tokenEnabled: next.tokenEnabled, session: next.session })
  }

  function updateAccess(action: () => Promise<AdminStatus>, message?: string) {
    return run(async () => {
      const next = await action()
      applyAccess(next, message ? "已移除目前登入的通行金鑰，請重新登入。" : undefined)
      return message
    }, true)
  }

  async function run(action: () => Promise<string | undefined>, security = false) {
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
        onExpired()
      } else if (security) {
        const message = authError(err)
        setError(message)
        if (shouldRefresh(err)) {
          try {
            applyAccess(await auth("status"), message)
          } catch {
            onExit({ message })
          }
        }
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

  const active = page.id === "Model Providers"
  const notice = (
    <div className={active ? "agent-notice" : "admin-notice"}>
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
  return (
    <div className="admin-shell">
      <SideNavigation
        page={page}
        setPage={setPage}
        busy={busy}
        onSignOut={() => updateAccess(() => auth("logout", {}))}
      />
      <main aria-busy={busy} className={active ? "settings-page" : undefined}>
        <Heading as="h1" id="page-heading" tabIndex={-1}>
          {page.title}
        </Heading>
        {!active && notice}
        {page === securityPage && (
          <SecuritySettings access={access} busy={busy} onUpdate={updateAccess} />
        )}
        <div hidden={!active}>
          <AgentSettingsForm
            settings={agent}
            notice={active && notice}
            active={active}
            busy={busy}
            onProvider={(action, message) =>
              run(async () => {
                setAgent(await post<AgentSettings>("/api/agent/providers", action))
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
                  setAgent(await request<AgentSettings>("/api/agent"))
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
                const agent = await request<AgentSettings>("/api/agent", {
                  method: "PUT",
                  body: JSON.stringify(policy),
                })
                setAgent(agent)
                return "已儲存允許清單、Bot 模型與推理等級。"
              })
            }
          />
        </div>
        <div className="chats-page" hidden={page.id !== "Chats"}>
          {page.id === "Chats" &&
            canRegister &&
            access.session.method === "token" &&
            !access.session.passkeys.length && (
              <PasskeyPrompt
                initial={prompt}
                onShown={onShown}
                onExpired={onExpired}
                onSettings={() => setPage(securityPage)}
              />
            )}
          <ChatAccess
            busy={busy}
            chats={chats}
            onChange={(change) =>
              run(async () => {
                setChats(await post<Chat[]>("/api/chats", change))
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
