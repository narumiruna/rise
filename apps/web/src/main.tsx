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
import { GitSettingsPage } from "./git-settings"
import { LocaleProvider, type MessageId, type Notice, useMessage } from "./i18n"
import { McpServers } from "./mcp-servers"
import { SideNavigation, securityPage, usePage } from "./navigation"
import { PasskeyPrompt } from "./passkey-prompt"
import { SecuritySettings } from "./security-settings"
import { SessionScreen, type SignedOut } from "./session-screen"
import "./styles.css"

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
  const t = useMessage()
  const { page, setPage } = usePage()
  const [access, setAccess] = useState(initial.access)
  const [chats, setChats] = useState(initial.chats)
  const [agent, setAgent] = useState(initial.agent)
  const [prompt, setPrompt] = useState(initial.access.session.showPrompt)
  const onShown = useCallback(() => setPrompt(false), [])
  const onExpired = useCallback(() => onExit({ message: expired }), [onExit])
  const [noticePage, setNoticePage] = useState(page)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageId>()
  const [status, setStatus] = useState<Notice>()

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
          setError((message) => (message === "providers.pollError" ? undefined : message))
          if (!refreshed.login || refreshed.login.state === "failed") {
            const item = refreshed.providers.find((p) => p.id === provider)
            setNoticePage(page)
            setStatus(
              item?.source === "oauth"
                ? { id: "providers.connected", values: { name: item.name } }
                : "providers.ended",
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
          setError("providers.pollError")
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

  function applyAccess(next: AdminStatus, message?: MessageId) {
    if (!next.session) {
      onExit({ status: next, message })
      return
    }
    if (next.hasPasskeys) setPrompt(false)
    setAccess({ tokenEnabled: next.tokenEnabled, session: next.session })
  }

  function updateAccess(action: () => Promise<AdminStatus>, message?: MessageId) {
    return run(async () => {
      const next = await action()
      applyAccess(next, message ? "auth.removedCurrent" : undefined)
      return message
    }, true)
  }

  async function run(action: () => Promise<Notice | undefined>, security = false) {
    if (busy) return false
    setBusy(true)
    setNoticePage(page)
    setError(undefined)
    setStatus(undefined)
    try {
      setStatus(await action())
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
        setError("providers.invalid")
      } else if (err instanceof Response && err.status === 409 && page.id === "Model Providers") {
        setError("providers.conflict")
      } else if (err instanceof Response && err.status === 502 && page.id === "Model Providers") {
        setError("providers.discoveryFailed")
      } else {
        setError("admin.failed")
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  const active = page.id === "Model Providers"
  const mcp = page.id === "MCP Servers"
  const git = page.id === "Git Settings"
  const statusText = typeof status === "object" ? t(status.id, status.values) : status && t(status)
  const notice = (
    <div className={active ? "agent-notice" : "admin-notice"}>
      {noticePage === page && error && (
        <Text as="p" role="alert" color="red" highContrast>
          {t(error)}
        </Text>
      )}
      <Text as="p" role="status" size="2" color="green" highContrast>
        {noticePage === page && !error && (busy ? t("common.processing") : statusText)}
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
      <main aria-busy={busy} className={active || mcp || git ? "settings-page" : undefined}>
        {!mcp && (
          <Heading as="h1" id="page-heading" tabIndex={-1}>
            {t(page.titleId)}
          </Heading>
        )}
        {!active && notice}
        {mcp && <McpServers busy={busy} onExpired={onExpired} />}
        {git && <GitSettingsPage busy={busy} onExpired={onExpired} />}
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
                return {
                  id: configured ? "providers.configured" : "providers.unconfigured",
                  values: { name: provider.name },
                }
              })
            }
            onDiscover={({ id, endpoint }, receive) =>
              run(async () => {
                const { modelIds } = await post<{ modelIds: string[] }>(
                  "/api/agent/providers/discover",
                  { id, endpoint },
                )
                receive(modelIds)
                return { id: "providers.found", values: { count: modelIds.length } }
              })
            }
            onSave={(policy) =>
              run(async () => {
                const agent = await request<AgentSettings>("/api/agent", {
                  method: "PUT",
                  body: JSON.stringify(policy),
                })
                setAgent(agent)
                return "providers.saved"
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
                return { id: "admin.chatUpdated", values: { id: String(change.id) } }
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
      <LocaleProvider>
        <App />
      </LocaleProvider>
    </Theme>,
  )
