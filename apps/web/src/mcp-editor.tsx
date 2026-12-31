import type {
  McpAction,
  McpDiscovery,
  McpOAuthInfo,
  McpOAuthRedirect,
  McpOAuthStart,
  McpServer,
  McpSettings,
} from "@narumitw/rise-contracts"
import { validEndpoint } from "@narumitw/rise-contracts/endpoints"
import {
  ArrowLeftIcon,
  CheckCircledIcon,
  CopyIcon,
  ExternalLinkIcon,
  TrashIcon,
} from "@radix-ui/react-icons"
import { Button, Heading, TextField } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { post } from "./auth"
import { type MessageId, useMessage } from "./i18n"
import {
  type AuthChoice,
  approveOrigin,
  authorizationUrl,
  canKeepToken,
  connection,
  type Fields,
  mcpPath,
  type OriginRequest,
  validId,
} from "./mcp"
import { Confirmation, Failure, Tools, useMcpRequest } from "./mcp-controls"

export type Edit = {
  server?: McpServer
  discovery?: McpDiscovery
}

type Action = "save" | "saveOff" | "remove" | "disconnect"

function OAuthDetails({
  info,
  busy,
  onStart,
}: {
  info: McpOAuthInfo
  busy: boolean
  onStart(client: Pick<McpOAuthStart, "clientId" | "clientSecret">): void
}) {
  const t = useMessage()
  const [copied, setCopied] = useState<MessageId>()
  const manual = info.registration === "manual"
  return (
    <form
      method="post"
      autoComplete="off"
      className="mcp-oauth"
      onSubmit={(event) => {
        event.preventDefault()
        if (busy) return
        const form = event.currentTarget
        const data = new FormData(form)
        const clientId = String(data.get("clientId") ?? "").trim()
        const clientSecret = String(data.get("clientSecret") ?? "")
        form.reset()
        onStart(manual ? { clientId, ...(clientSecret && { clientSecret }) } : {})
      }}
    >
      <Heading as="h3" size="3" id="mcp-review" tabIndex={-1}>
        {t("mcp.reviewOAuth")}
      </Heading>
      <dl>
        <dt>{t("mcp.issuer")}</dt>
        <dd>{info.issuer}</dd>
        {!!info.oauthOrigins.length && (
          <>
            <dt>{t("mcp.oauthOrigins")}</dt>
            <dd>
              {info.oauthOrigins.map((origin) => (
                <div key={origin}>
                  <code dir="ltr">{origin}</code>
                </div>
              ))}
            </dd>
          </>
        )}
        <dt>{t("mcp.scopes")}</dt>
        <dd>
          {info.scope || t("mcp.defaultScope")}
          {info.scope.split(" ").includes("offline_access") && (
            <small>{t("mcp.offlineAccess")}</small>
          )}
        </dd>
        <dt>{t("mcp.callback")}</dt>
        <dd>
          <code>{info.redirectUrl}</code>
          <Button
            type="button"
            variant="ghost"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(info.redirectUrl)
                setCopied("mcp.copied")
              } catch {
                setCopied("mcp.copyManually")
              }
            }}
          >
            <CopyIcon aria-hidden />
            {t("mcp.copy")}
          </Button>
          <small role="status">{copied && t(copied)}</small>
        </dd>
      </dl>
      <p>{t(`mcp.${info.registration}`)}</p>
      {manual && (
        <div className="mcp-fields">
          <label htmlFor="mcp-client-id">
            {t("mcp.clientId")}
            <TextField.Root
              id="mcp-client-id"
              name="clientId"
              maxLength={1024}
              required
              pattern=".*\S.*"
              spellCheck={false}
              readOnly={busy}
            />
          </label>
          <label htmlFor="mcp-client-secret">
            {t("mcp.clientSecret")}
            <TextField.Root
              id="mcp-client-secret"
              name="clientSecret"
              type="password"
              maxLength={8192}
              autoComplete="off"
              readOnly={busy}
            />
          </label>
        </div>
      )}
      <p>{t("mcp.sharedAccount")}</p>
      <Button type="submit" disabled={busy}>
        {t("mcp.connect")}
        <ExternalLinkIcon aria-hidden />
      </Button>
    </form>
  )
}

export function McpEditor({
  initial: { server, discovery: initialDiscovery },
  settings,
  busy,
  onExpired,
  onDiscard,
  onDone,
}: {
  initial: Edit
  settings: McpSettings
  busy: boolean
  onExpired(): void
  onDiscard(): void
  onDone(settings: McpSettings, message: MessageId, id: string): void
}) {
  const t = useMessage()
  const restored = initialDiscovery?.connection
  const { run, pending, error, setError } = useMcpRequest(onExpired)
  const [fields, setFields] = useState<Fields>({
    id: restored?.id ?? server?.id ?? "",
    endpoint: restored?.endpoint ?? server?.endpoint ?? "",
    mode: initialDiscovery ? "oauth" : (server?.authMode ?? "auto"),
  })
  const { id, endpoint, mode } = fields
  const token = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState(restored?.draft)
  const [discovery, setDiscovery] = useState(initialDiscovery)
  const tools = discovery && "tools" in discovery ? discovery.tools : undefined
  const oauth = discovery && "oauth" in discovery ? discovery.oauth : undefined
  const approval = discovery && "confirmOrigin" in discovery ? discovery : undefined
  const [invalid, setInvalid] = useState<{ field: string; message: MessageId }>()
  const [confirm, setConfirm] = useState<Action>()
  const retained = canKeepToken(server, endpoint)
  const sameOAuth = server?.authMode === "oauth" && server.endpoint === endpoint && mode === "oauth"
  const needsLogin = error === "mcp.authentication" || error === "mcp.unexpectedScope"
  const noKey = !settings.encryptionAvailable && (mode === "oauth" || mode === "bearer")
  const locked = busy || pending

  useEffect(() => {
    if (document.getElementById("mcp-review")) return
    document.getElementById("page-heading")?.focus({ preventScroll: true })
    window.scrollTo(0, 0)
  }, [])

  useEffect(() => {
    if (approval || oauth) document.getElementById("mcp-review")?.focus()
  }, [approval, oauth])

  function change(patch: Partial<Fields>) {
    if (draft) {
      onDiscard()
      setDraft(undefined)
    }
    if (token.current && (patch.endpoint !== undefined || patch.id !== undefined))
      token.current.value = ""
    setFields({ ...fields, ...patch })
    setDiscovery(undefined)
    setError(undefined)
    setInvalid(undefined)
  }

  function reject(field: string, message: MessageId) {
    setInvalid({ field, message })
    document.getElementById(field)?.focus()
    return false
  }

  function valid() {
    if (!validId(id)) return reject("mcp-id", "mcp.idHint")
    if (!server && settings.servers.some((s) => s.id === id))
      return reject("mcp-id", "custom.idTaken")
    if (!validEndpoint(endpoint, "mcp")) return reject("mcp-endpoint", "mcp.invalidEndpoint")
    if (mode === "bearer" && !retained && !token.current?.value.trim())
      return reject("mcp-token", "mcp.tokenRequired")
    return true
  }

  // Read a replacement token only for the outgoing request. Never put it in a draft.
  function current() {
    return connection(fields, server, token.current?.value.trim(), draft)
  }

  function failed(message: MessageId) {
    const expired = message === "mcp.expired" || message === "mcp.conflict"
    if (expired) {
      onDiscard()
      setDraft(undefined)
    }
    if (expired || tools) setDiscovery(undefined)
  }

  function test(intent: "test" | "login" | OriginRequest = "test") {
    if (locked || noKey || !valid()) return
    setInvalid(undefined)
    setDiscovery(undefined)
    const body =
      intent === "test"
        ? current()
        : intent === "login"
          ? { ...current(), login: true }
          : approveOrigin(intent)
    void run(
      () => post<McpDiscovery>(`${mcpPath}/discover`, body),
      (result) => {
        setDiscovery(result)
        if ("tools" in result) {
          if (mode === "auto") setFields({ ...fields, mode: "none" })
          requestAnimationFrame(() => document.getElementById("mcp-test")?.focus())
        } else {
          setFields({ ...fields, mode: "oauth" })
        }
      },
      failed,
    )
  }

  function start(client: Pick<McpOAuthStart, "clientId" | "clientSecret">) {
    if (!oauth || locked || noKey) return
    const body: McpOAuthStart = {
      ...connection(fields, server, undefined, draft),
      fingerprint: oauth.fingerprint,
      oauthOrigins: oauth.oauthOrigins,
      ...client,
    }
    void run(
      () => post<McpOAuthRedirect>(`${mcpPath}/oauth/start`, body),
      (result) => {
        const url = authorizationUrl(result.authorizationUrl, endpoint, oauth.oauthOrigins)
        // Back from the provider can cancel this login, but cannot finish it.
        window.history.replaceState({ ...window.history.state, mcpCancel: result.cancel }, "")
        window.location.assign(url)
      },
      (message) => {
        if (message === "mcp.registration")
          setDiscovery({ oauth: { ...oauth, registration: "manual" } })
        else failed(message)
      },
    )
  }

  function commit(action: Action) {
    if (locked) return
    if (action === "save" || action === "saveOff") {
      if (!tools || noKey || !valid()) return
      const enabled = action === "save"
      const body: McpAction = { action: "save", ...current(), enabled }
      void run(
        () => post<McpSettings>(mcpPath, body),
        (next) => {
          onDone(next, enabled ? "mcp.enabled" : "mcp.savedOff", id)
        },
        failed,
      )
    } else if (server) {
      const target = { id, revision: server.revision }
      const remove = action === "remove"
      void run(
        () =>
          remove
            ? post<McpSettings>(mcpPath, { action, ...target } satisfies McpAction)
            : post<McpSettings>(`${mcpPath}/oauth/disconnect`, target),
        (next) => {
          onDiscard()
          onDone(next, remove ? "mcp.removed" : "mcp.disconnected", id)
        },
        failed,
      )
    }
  }

  const back = () => window.history.back()
  return (
    <div className="mcp" aria-busy={locked}>
      <header className="mcp-editor-heading">
        <Button
          type="button"
          variant="outline"
          aria-label={t("mcp.back")}
          onClick={back}
          disabled={locked}
        >
          <ArrowLeftIcon aria-hidden />
        </Button>
        <div>
          <Heading as="h1" id="page-heading" tabIndex={-1}>
            {server ? t("mcp.edit", { id }) : t("mcp.new")}
          </Heading>
          <p>{t(server ? "mcp.editHint" : "mcp.newHint")}</p>
        </div>
        {server ? (
          <Button
            type="button"
            id="mcp-remove"
            color="red"
            variant="ghost"
            disabled={locked}
            onClick={() => setConfirm("remove")}
          >
            <TrashIcon aria-hidden />
            {t("mcp.remove")}
          </Button>
        ) : (
          <Button type="button" variant="ghost" disabled={locked} onClick={back}>
            {t("common.cancel")}
          </Button>
        )}
      </header>
      <section className="mcp-panel">
        <div className="mcp-bar">
          <Heading as="h2">{t("mcp.connection")}</Heading>
          <small>Streamable HTTP</small>
        </div>
        <form
          method="post"
          noValidate
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault()
            test()
          }}
        >
          <div className="mcp-fields">
            <div>
              <label htmlFor="mcp-id">{t("mcp.id")}</label>
              <TextField.Root
                id="mcp-id"
                required
                maxLength={32}
                value={id}
                readOnly={!!server || locked}
                autoCapitalize="none"
                spellCheck={false}
                aria-describedby="mcp-id-hint mcp-invalid"
                aria-invalid={invalid?.field === "mcp-id"}
                onChange={(event) => change({ id: event.target.value })}
              />
              <small id="mcp-id-hint">{t(server ? "mcp.fixed" : "mcp.idHint")}</small>
            </div>
            <div>
              <label htmlFor="mcp-endpoint">{t("mcp.endpoint")}</label>
              <TextField.Root
                id="mcp-endpoint"
                type="url"
                required
                maxLength={512}
                readOnly={locked}
                value={endpoint}
                placeholder="https://tools.example.com/mcp"
                autoComplete="off"
                spellCheck={false}
                aria-describedby="mcp-origin-hint mcp-invalid"
                aria-invalid={invalid?.field === "mcp-endpoint"}
                onChange={(event) => change({ endpoint: event.target.value })}
              />
              <small id="mcp-origin-hint">{t("mcp.endpointHint")}</small>
            </div>
          </div>
          <div className="mcp-fields mcp-auth">
            <label htmlFor="mcp-auth">
              {t("mcp.auth")}
              <select
                id="mcp-auth"
                value={mode}
                disabled={locked}
                onChange={(event) => change({ mode: event.target.value as AuthChoice })}
              >
                {!server && <option value="auto">{t("mcp.auto")}</option>}
                <option value="none">{t("mcp.none")}</option>
                <option value="bearer">{t("mcp.bearer")}</option>
                <option value="oauth">{t("mcp.oauth")}</option>
              </select>
            </label>
            {mode === "bearer" && !noKey && (
              <div>
                <label htmlFor="mcp-token">{t("mcp.bearer")}</label>
                <TextField.Root
                  ref={token}
                  id="mcp-token"
                  type="password"
                  maxLength={8192}
                  required={!retained}
                  autoComplete="off"
                  readOnly={locked}
                  aria-invalid={invalid?.field === "mcp-token"}
                  aria-describedby="mcp-token-hint mcp-invalid"
                  onChange={() => change({})}
                />
                <small id="mcp-token-hint">{t(retained ? "mcp.keepToken" : "mcp.tokenHint")}</small>
              </div>
            )}
            {sameOAuth && !draft && (
              <div className="mcp-actions">
                <span>
                  {t(server.reconnect || needsLogin ? "mcp.reconnect" : "mcp.authorized")}
                </span>
                {!oauth && !approval && (
                  <Button
                    type="button"
                    disabled={locked || noKey}
                    variant="outline"
                    onClick={() => test("login")}
                  >
                    {t("mcp.reauthorize")}
                  </Button>
                )}
                <Button
                  type="button"
                  id="mcp-disconnect"
                  color="red"
                  variant="ghost"
                  disabled={locked}
                  onClick={() => setConfirm("disconnect")}
                >
                  {t("connection.disconnect")}
                </Button>
              </div>
            )}
          </div>
          {noKey && <p className="mcp-note mcp-impact">{t("mcp.encryption")}</p>}
          {server &&
            server.authMode !== "none" &&
            (mode !== server.authMode || endpoint !== server.endpoint) && (
              <p className="mcp-note mcp-impact">{t("mcp.changed")}</p>
            )}
          <div id="mcp-invalid" role="alert">
            {invalid && t(invalid.message)}
          </div>
          <div className="mcp-test-row">
            <Button
              id="mcp-test"
              type="submit"
              variant={discovery ? "outline" : "solid"}
              disabled={locked || noKey}
            >
              {t(discovery ? "mcp.retest" : "mcp.testConnection")}
            </Button>
            <div role="status" className={tools ? "mcp-note" : undefined}>
              {pending ? (
                t("common.processing")
              ) : tools ? (
                <>
                  <CheckCircledIcon aria-hidden />
                  {t("mcp.tested", { id, count: tools.length })}
                </>
              ) : (
                t("mcp.testHint")
              )}
            </div>
          </div>
        </form>
        {error && (
          <Failure
            message={mode === "auto" && error === "mcp.authentication" ? "mcp.bearerOnly" : error}
            reload={back}
          >
            {draft && needsLogin && !oauth && !approval && (
              <Button
                type="button"
                variant="outline"
                disabled={locked || noKey}
                onClick={() => test("login")}
              >
                {t("mcp.reauthorize")}
              </Button>
            )}
          </Failure>
        )}
        {approval && (
          <section className="mcp-approval" aria-labelledby="mcp-review">
            <Heading as="h3" size="3" id="mcp-review" tabIndex={-1}>
              {t("mcp.confirmOrigin")}
            </Heading>
            <code dir="ltr">{approval.confirmOrigin}</code>
            <p>{t("mcp.originRisk")}</p>
            <div className="mcp-actions">
              <Button
                id="mcp-decline-origin"
                type="button"
                variant="outline"
                disabled={locked}
                onClick={() => {
                  setDiscovery(undefined)
                  document.getElementById("mcp-test")?.focus()
                }}
              >
                {t("mcp.declineOrigin")}
              </Button>
              <Button
                id="mcp-allow-origin"
                type="button"
                disabled={locked || noKey}
                onClick={() => test(approval)}
              >
                {t("mcp.allowOrigin")}
              </Button>
            </div>
          </section>
        )}
        {oauth && !noKey && <OAuthDetails info={oauth} busy={locked} onStart={start} />}
        {draft && <p className="mcp-note">{t(oauth ? "mcp.stepUp" : "mcp.staged")}</p>}
      </section>
      <section className="mcp-panel">
        <Tools tools={tools} />
      </section>
      <footer className="mcp-bar mcp-save">
        <small>{t(tools ? "mcp.disabledHint" : "mcp.testFirst")}</small>
        <div className="mcp-actions">
          <Button
            id="mcp-saveOff"
            type="button"
            variant="outline"
            disabled={locked || !tools || noKey}
            onClick={() => (server?.enabled ? setConfirm("saveOff") : commit("saveOff"))}
          >
            {t("mcp.saveOff")}
          </Button>
          <Button
            id="mcp-save"
            type="button"
            disabled={locked || !tools || noKey}
            onClick={() => setConfirm("save")}
          >
            {t("mcp.saveOn")}
          </Button>
        </div>
      </footer>
      {confirm && (
        <Confirmation
          action={confirm}
          id={id}
          onDismiss={() => {
            setConfirm(undefined)
            requestAnimationFrame(() => document.getElementById(`mcp-${confirm}`)?.focus())
          }}
          onConfirm={() => commit(confirm)}
        />
      )}
    </div>
  )
}
