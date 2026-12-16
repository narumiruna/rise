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
import { type MessageId, useMessage, usePageTitle } from "./i18n"
import { LanguageSelect } from "./i18n/language-select"
import { PasskeyIcon } from "./security-icons"
import { TokenField, takeToken } from "./token-field"
import "./session-screen.css"

export type SignedOut = { status?: AdminStatus; message?: MessageId }

export function SessionScreen({
  initial,
  onSignIn,
}: {
  initial: SignedOut
  onSignIn(session: Dashboard): void
}) {
  const t = useMessage()
  usePageTitle("auth.title")
  const [status, setStatus] = useState(initial.status)
  const [busy, setBusy] = useState(!initial.status)
  const [error, setError] = useState(initial.message)
  const [useToken, setUseToken] = useState(false)
  const hasPasskey = status?.hasPasskeys && canVerify
  const tokenForm = status?.tokenEnabled && (!hasPasskey || useToken)

  const load = useCallback(
    async (result?: AdminStatus, message?: MessageId) => {
      setBusy(true)
      setError(undefined)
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
        setError(unauthorized ? expired : "auth.loadFailed")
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
    setError(undefined)
    try {
      const next =
        token === undefined ? await passkey({ action: "login" }) : await auth("token", { token })
      await load(next)
    } catch (err) {
      const message =
        token !== undefined && err instanceof Response && err.status === 403
          ? "auth.invalidToken"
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
            {t("auth.heading")}
          </Heading>
        </header>
        <LanguageSelect />
        {status && (
          <p id="login-hint">
            {!canVerify && status.hasPasskeys && <>{t("auth.browserUnsupported")} </>}
            {!status.tokenEnabled
              ? t("auth.passkeyOnly")
              : !status.hasPasskeys
                ? t("auth.firstUse")
                : tokenForm
                  ? t("auth.tokenHint")
                  : t("auth.passkeyHint")}
          </p>
        )}
        {error && (
          <Callout.Root role="alert" color="red">
            <Callout.Icon>
              <ExclamationTriangleIcon />
            </Callout.Icon>
            <Callout.Text>{t(error)}</Callout.Text>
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
              {busy ? t("auth.signingIn") : t("auth.signIn")}
            </Button>
          </form>
        ) : hasPasskey ? (
          <Button type="button" size="3" disabled={busy} onClick={() => signIn()}>
            <PasskeyIcon />
            {t("auth.passkeySignIn")}
          </Button>
        ) : (
          <Button type="button" size="3" disabled={busy} onClick={() => load()}>
            {busy ? t("auth.loading") : t("auth.retry")}
          </Button>
        )}
        {hasPasskey && status.tokenEnabled && (
          <Button
            type="button"
            disabled={busy}
            variant="ghost"
            onClick={() => {
              setError(undefined)
              setUseToken(!useToken)
              if (!useToken) requestAnimationFrame(() => document.getElementById("token")?.focus())
            }}
          >
            {tokenForm ? t("auth.usePasskey") : t("auth.useToken")}
          </Button>
        )}
        {status && !status.tokenEnabled && (
          <details>
            <summary>{t("auth.noPasskey")}</summary>
            <p>
              {t("auth.otherDevice")} {t(recovery)}
            </p>
          </details>
        )}
      </section>
    </main>
  )
}
