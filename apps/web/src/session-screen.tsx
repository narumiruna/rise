import type { AdminStatus, AgentSettings, Chat } from "@narumitw/rise-contracts"
import { ExclamationTriangleIcon } from "@radix-ui/react-icons"
import { Button, Callout, Heading } from "@radix-ui/themes"
import { useCallback, useEffect, useState } from "react"
import garden from "./assets/sumire-garden.svg?no-inline"
import {
  auth,
  authError,
  canVerify,
  type Dashboard,
  expired,
  passkey,
  recovery,
  request,
  shouldRefresh,
} from "./auth"
import { BrandIcon } from "./brand-icon"
import { PasskeyIcon } from "./security-icons"
import { TokenField, takeToken } from "./token-field"
import "./session-screen.css"

export type SignedOut = { status?: AdminStatus; message?: string }

export function SessionScreen({
  initial,
  onSignIn,
}: {
  initial: SignedOut
  onSignIn(session: Dashboard): void
}) {
  const [status, setStatus] = useState(initial.status)
  const [busy, setBusy] = useState(!initial.status)
  const [error, setError] = useState(initial.message ?? "")
  const [useToken, setUseToken] = useState(false)
  const hasPasskey = status?.hasPasskeys && canVerify
  const tokenForm = status?.tokenEnabled && (!hasPasskey || useToken)

  const load = useCallback(
    async (result?: AdminStatus, message = "") => {
      setBusy(true)
      setError("")
      try {
        const next = result ?? (await auth("status"))
        if (!next.session) {
          setStatus(next)
          setError(message)
          return
        }
        const [chats, agent] = await Promise.all([
          request<Chat[]>("/api/chats"),
          request<AgentSettings>("/api/agent"),
        ])
        onSignIn({
          access: { tokenEnabled: next.tokenEnabled, session: next.session },
          chats,
          agent,
        })
      } catch (err) {
        const unauthorized = err instanceof Response && err.status === 401
        const current = unauthorized ? await auth("status").catch(() => undefined) : undefined
        setStatus(current?.session === null ? current : undefined)
        setError(unauthorized ? expired : "無法讀取登入狀態或管理資料，請重試。")
      } finally {
        setBusy(false)
      }
    },
    [onSignIn],
  )

  useEffect(() => {
    if (!initial.status) void load(undefined, initial.message)
  }, [initial, load])

  async function signIn(token?: string) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const next =
        token === undefined ? await passkey({ action: "login" }) : await auth("token", { token })
      await load(next)
    } catch (err) {
      const message =
        token !== undefined && err instanceof Response && err.status === 403
          ? "管理金鑰無效或已停用，請確認後重試。"
          : authError(err)
      if (shouldRefresh(err)) {
        setStatus(undefined)
        await load(undefined, message)
      } else {
        setError(message)
        setBusy(false)
      }
    }
  }

  return (
    <main className="session-page">
      <img className="session-garden" src={garden} alt="" />
      <section className="session-content" aria-busy={busy}>
        <header>
          <BrandIcon />
          <Heading as="h1" id="current-section-heading">
            Rise 聊天室管理
          </Heading>
        </header>
        {status && (
          <p id="login-hint">
            {!canVerify &&
              status.hasPasskeys &&
              "此瀏覽器無法使用通行金鑰，請更新瀏覽器或改用其他裝置。"}
            {!status.tokenEnabled
              ? "管理金鑰已停用，僅限通行金鑰登入。"
              : !status.hasPasskeys
                ? "第一次使用 Rise？請用部署時設定的管理金鑰登入。"
                : tokenForm
                  ? "請使用部署時設定的管理金鑰登入。"
                  : "使用通行金鑰登入，或改用部署時設定的管理金鑰。"}
          </p>
        )}
        {error && (
          <Callout.Root role="alert" color="red">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{error}</Callout.Text>
          </Callout.Root>
        )}
        {tokenForm ? (
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault()
              void signIn(takeToken(event.currentTarget))
            }}
          >
            <TokenField busy={busy} hint="login-hint" />
            <Button type="submit" size="3" disabled={busy}>
              {busy ? "登入中…" : "登入"}
            </Button>
          </form>
        ) : hasPasskey ? (
          <Button type="button" size="3" disabled={busy} onClick={() => signIn()}>
            <PasskeyIcon />
            使用通行金鑰登入
          </Button>
        ) : (
          <Button type="button" size="3" disabled={busy} onClick={() => load()}>
            {busy ? "讀取中…" : "重試"}
          </Button>
        )}
        {hasPasskey && status.tokenEnabled && (
          <Button
            type="button"
            disabled={busy}
            variant="ghost"
            onClick={() => {
              setError("")
              setUseToken(!useToken)
              if (!useToken) requestAnimationFrame(() => document.getElementById("token")?.focus())
            }}
          >
            {tokenForm ? "改用通行金鑰" : "改用管理金鑰"}
          </Button>
        )}
        {status && !status.tokenEnabled && (
          <details>
            <summary>無法使用通行金鑰？</summary>
            <p>請先改用其他裝置登入。{recovery}</p>
          </details>
        )}
      </section>
    </main>
  )
}
