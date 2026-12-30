import type {
  McpAction,
  McpDiscovery,
  McpServer,
  McpSettings,
  McpTool,
} from "@narumitw/rise-contracts"
import { Link2Icon, LockClosedIcon, PlusIcon } from "@radix-ui/react-icons"
import { Badge, Button, Heading, Switch } from "@radix-ui/themes"
import { useCallback, useEffect, useRef, useState } from "react"
import { useIntl } from "react-intl"
import { post, request } from "./auth"
import { type MessageId, type Notice, useMessage } from "./i18n"
import { mcpPath, takeMcpReturn } from "./mcp"
import { Confirmation, Failure, useMcpRequest } from "./mcp-controls"
import { type Edit, McpEditor } from "./mcp-editor"
import "./mcp-servers.css"

// Strip the fragment before the shell even starts checking the Rise session.
let incoming = takeMcpReturn()

function TestStatus({ test }: { test: McpServer["lastTest"] }) {
  const intl = useIntl()
  const t = useMessage()
  const failed = test?.count === null
  return (
    <div className="mcp-test-status">
      <Badge highContrast color={!test ? "gray" : failed ? "orange" : "green"}>
        {t(!test ? "mcp.untested" : failed ? "mcp.failed" : "mcp.passed")}
      </Badge>
      {test && (
        <small>{intl.formatDate(test.at, { dateStyle: "short", timeStyle: "short" })}</small>
      )}
    </div>
  )
}

export function McpServers({ busy, onExpired }: { busy: boolean; onExpired(): void }) {
  const t = useMessage()
  const { run, pending, error, setError } = useMcpRequest(onExpired)
  const [settings, setSettings] = useState<McpSettings>()
  const [editing, setEditing] = useState<Edit>()
  const [toggle, setToggle] = useState<{ server: McpServer; tools?: McpTool[] }>()
  const [notice, setNotice] = useState<Notice>()
  const [targetId, setTargetId] = useState<string>()
  const staged = useRef<string>(undefined)
  const focus = useRef<string>(undefined)
  const locked = busy || pending

  const discard = useCallback(() => {
    const draft = staged.current
    if (!draft) return
    staged.current = undefined
    void request(`${mcpPath}/oauth/cancel`, {
      method: "POST",
      body: JSON.stringify({ draft }),
      keepalive: true,
    }).catch((err) => {
      if (err instanceof Response && err.status === 401) onExpired()
    })
  }, [onExpired])

  const edit = useCallback(
    (initial: Edit) => {
      // Back exits the editor. Never put form fields or the staged grant in history.
      window.history.pushState({ mcpEditor: true }, "")
      setNotice(undefined)
      setError(undefined)
      setEditing(initial)
    },
    [setError],
  )

  const load = useCallback(
    (failure?: MessageId) => {
      const draft = staged.current
      setTargetId(undefined)
      setNotice(undefined)
      void run(
        async () => {
          const settings = await request<McpSettings>(mcpPath)
          if (!draft) return { settings }
          const result = await post<McpDiscovery>(`${mcpPath}/discover`, { draft })
          return { settings, result }
        },
        ({ settings, result }) => {
          setSettings(settings)
          if (failure) {
            setError(failure)
            setNotice("mcp.oauthRetry")
          }
          if (!result) return
          if (
            !draft ||
            result.connection?.authMode !== "oauth" ||
            result.connection.draft !== draft
          ) {
            discard()
            setError("mcp.expired")
            return
          }
          const { id, endpoint, revision } = result.connection
          const server = settings.servers.find((s) => s.id === id)
          if (server?.revision !== revision) {
            discard()
            setError("mcp.conflict")
            return
          }
          const restored = { id, endpoint, draft }
          if ("oauth" in result) edit({ server, restored, oauth: result.oauth })
          else edit({ server, restored: { ...restored, tools: result.tools } })
        },
        (message) => {
          if (message === "mcp.expired" || message === "mcp.conflict") discard()
        },
      )
    },
    [discard, edit, run, setError],
  )

  useEffect(() => {
    // Back may restore the original page from the browser cache or reload it.
    function cancelPending() {
      const history = window.history
      const cancel = history.state?.mcpCancel
      if (typeof cancel !== "string") return
      history.replaceState({ mcpEditor: true }, "")
      void post(`${mcpPath}/oauth/cancel`, { cancel }).catch((err) => {
        if (err instanceof Response && err.status === 401) onExpired()
      })
    }
    cancelPending()
    window.addEventListener("pageshow", cancelPending)
    return () => window.removeEventListener("pageshow", cancelPending)
  }, [onExpired])

  useEffect(() => {
    staged.current = incoming?.draft
    load(incoming?.error)
    incoming = undefined
    window.addEventListener("pagehide", discard)
    return () => {
      window.removeEventListener("pagehide", discard)
      discard()
    }
  }, [discard, load])

  useEffect(() => {
    if (!editing) return
    const back = () => {
      discard()
      setEditing(undefined)
      if (!focus.current) {
        focus.current = editing.server ? `mcp-edit-${editing.server.id}` : "mcp-add"
        load()
      }
    }
    window.addEventListener("popstate", back)
    return () => window.removeEventListener("popstate", back)
  }, [discard, editing, load])

  useEffect(() => {
    if (pending || editing || toggle || !focus.current) return
    const target = document.getElementById(focus.current) ?? document.getElementById("page-heading")
    focus.current = undefined
    if (!error) target?.focus()
  }, [pending, editing, toggle, error])

  function test(server: McpServer, enable = false) {
    const { id, revision, endpoint, authMode } = server
    setTargetId(id)
    setNotice(undefined)
    void run(
      async () => {
        const result = await post<McpDiscovery>(`${mcpPath}/discover`, {
          id,
          revision,
          endpoint,
          authMode,
        }).catch((err) => {
          if (err instanceof Response && err.status !== 401) return err
          throw err
        })
        // Discover updates the saved test summary even on a remote failure.
        return { result, current: await request<McpSettings>(mcpPath) }
      },
      ({ result, current }) => {
        setSettings(current)
        const fresh = current.servers.find((s) => s.id === id)
        if (fresh?.revision !== revision) return setError("mcp.conflict")
        if (result instanceof Response) throw result
        if ("oauth" in result) return edit({ server: fresh, oauth: result.oauth })
        if (enable) setToggle({ server: fresh, tools: result.tools })
        else {
          setNotice({ id: "mcp.tested", values: { id, count: result.tools.length } })
          focus.current = `mcp-test-${id}`
        }
      },
    )
  }

  function switchServer({ id, revision, enabled }: McpServer) {
    setTargetId(id)
    setNotice(undefined)
    const action: McpAction = { action: "toggle", id, revision, enabled: !enabled }
    void run(
      () => post<McpSettings>(mcpPath, action),
      (next) => {
        setSettings(next)
        setNotice({ id: enabled ? "mcp.disabled" : "mcp.enabled", values: { id } })
      },
    )
  }

  if (editing && settings) {
    return (
      <McpEditor
        initial={editing}
        settings={settings}
        busy={busy}
        onExpired={onExpired}
        onDiscard={discard}
        onDone={(next, message, id) => {
          staged.current = undefined
          setSettings(next)
          setNotice({ id: message, values: { id } })
          focus.current = next.servers.some((s) => s.id === id) ? `mcp-edit-${id}` : "mcp-add"
          window.history.back()
        }}
      />
    )
  }

  const blocked = !settings?.origins.length
  const servers = settings?.servers ?? []
  const target = servers.find((s) => s.id === targetId)
  const full = servers.length >= 8
  const add = (
    <Button id="mcp-add" type="button" disabled={locked || full} onClick={() => edit({})}>
      <PlusIcon aria-hidden />
      {t("mcp.add")}
    </Button>
  )
  return (
    <div className="mcp" aria-busy={locked}>
      <header className="mcp-bar">
        <div>
          <Heading as="h1" id="page-heading" tabIndex={-1}>
            {t("nav.mcp")}
          </Heading>
          <p>{t("mcp.summary")}</p>
          {full && <small>{t("mcp.full")}</small>}
        </div>
        {!!servers.length && !blocked && add}
      </header>
      {error && (
        <Failure
          message={error}
          reload={() => {
            discard()
            load()
          }}
        >
          {typeof notice === "string" && <div>{t(notice)}</div>}
          {target && (
            <Button type="button" variant="outline" onClick={() => edit({ server: target })}>
              {t("mcp.settingsLabel", { id: target.id })}
            </Button>
          )}
        </Failure>
      )}
      <div className="mcp-progress" role="status">
        {pending
          ? target
            ? t("mcp.working", { id: target.id })
            : t("auth.loading")
          : typeof notice === "object" && t(notice.id, notice.values)}
      </div>
      {!settings && error && error !== "mcp.conflict" && (
        <div className="mcp-actions">
          <Button type="button" onClick={() => load()}>
            {t("auth.retry")}
          </Button>
          {staged.current && (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                discard()
                load()
              }}
            >
              {t("common.cancel")}
            </Button>
          )}
        </div>
      )}
      {settings && (blocked || !servers.length) && (
        <section className="mcp-panel mcp-empty">
          <span className="mcp-symbol">{blocked ? <LockClosedIcon /> : <Link2Icon />}</span>
          <Heading as="h2">{t(blocked ? "mcp.blocked" : "mcp.empty")}</Heading>
          <p>{t(blocked ? "mcp.noOrigins" : "mcp.emptyHint")}</p>
          {!blocked && add}
        </section>
      )}
      {!!servers.length && (
        <section className="mcp-panel mcp-list" aria-label={t("nav.mcp")}>
          <div className="mcp-row mcp-head" aria-hidden>
            <span>{t("mcp.server")}</span>
            <span>{t("mcp.lastTest")}</span>
            <span>{t("mcp.toolCount")}</span>
            <span>{t("common.enabled")}</span>
            <span>{t("mcp.actions")}</span>
          </div>
          {servers.map((server) => {
            const { id, endpoint, enabled, authMode, reconnect, lastTest } = server
            return (
              <article key={id} className="mcp-row" aria-label={id}>
                <div className="mcp-identity">
                  <span className="mcp-symbol">
                    <Link2Icon aria-hidden />
                  </span>
                  <div>
                    <strong>{id}</strong>
                    <small>
                      {new URL(endpoint).host} · {t(`mcp.${authMode}`)}
                    </small>
                    {reconnect && (
                      <Badge color="orange" highContrast>
                        {t("mcp.reconnect")}
                      </Badge>
                    )}
                  </div>
                </div>
                <TestStatus test={lastTest} />
                <span>
                  {lastTest?.count == null
                    ? t("mcp.unavailable")
                    : t("mcp.count", { count: lastTest.count })}
                </span>
                <Switch
                  id={`mcp-switch-${id}`}
                  size="3"
                  aria-label={t(enabled ? "mcp.disableLabel" : "mcp.enableLabel", { id })}
                  disabled={locked}
                  checked={enabled}
                  onCheckedChange={() => (enabled ? setToggle({ server }) : test(server, true))}
                />
                <div className="mcp-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    id={`mcp-test-${id}`}
                    aria-label={t("mcp.testLabel", { id })}
                    disabled={locked}
                    onClick={() => test(server)}
                  >
                    {t("mcp.test")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    id={`mcp-edit-${id}`}
                    aria-label={t("mcp.settingsLabel", { id })}
                    disabled={locked}
                    onClick={() => edit({ server })}
                  >
                    {t("mcp.settings")}
                  </Button>
                </div>
              </article>
            )
          })}
        </section>
      )}
      {settings && !blocked && (
        <details className="mcp-policy">
          <summary>{t("mcp.policy")}</summary>
          <p>{t("mcp.policyHint")}</p>
          <div className="mcp-actions">
            {settings.origins.map((origin) => (
              <code key={origin}>{origin}</code>
            ))}
          </div>
        </details>
      )}
      {toggle && (
        <Confirmation
          action={toggle.server.enabled ? "disable" : "enable"}
          id={toggle.server.id}
          tools={toggle.tools}
          onDismiss={() => {
            focus.current = `mcp-switch-${toggle.server.id}`
            setToggle(undefined)
          }}
          onConfirm={() => switchServer(toggle.server)}
        />
      )}
    </div>
  )
}
