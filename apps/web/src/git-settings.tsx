import { DownloadIcon, FileTextIcon, InfoCircledIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Flex, Heading, Switch, Text } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { request } from "./auth"
import { type GitView, gitRequests } from "./git"
import { GitIcon } from "./git-icon"
import { Message, useMessage } from "./i18n"
import "./git-settings.css"

function GitLimits() {
  const t = useMessage()
  return (
    <details>
      <summary>{t("git.limits")}</summary>
      <p>
        <Message id="git.cloneLimits" values={{ clone: <code>git_clone</code> }} />
      </p>
      <p>
        <Message
          id="git.localTools"
          values={{
            status: <code>git_status</code>,
            diff: <code>git_diff</code>,
            log: <code>git_log</code>,
            branch: <code>git_branch</code>,
          }}
        />
      </p>
      <p>{t("git.noPush")}</p>
    </details>
  )
}

export function GitSettingsPage({ busy, onExpired }: { busy: boolean; onExpired(): void }) {
  const t = useMessage()
  const requests = useRef<ReturnType<typeof gitRequests>>(null)
  const [{ settings, pending, error, saved }, setView] = useState<GitView>({
    pending: "auth.loading",
  })
  const [confirm, setConfirm] = useState(false)
  const action = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  const locked = busy || !!pending

  useEffect(() => {
    const git = gitRequests(request, setView, onExpired)
    requests.current = git
    void git.run()
    return git.abort
  }, [onExpired])

  useEffect(() => {
    if (confirm || locked || !restoreFocus.current) return
    restoreFocus.current = false
    if (document.activeElement === document.body) action.current?.focus()
  }, [confirm, locked])

  const enabled = settings?.enabled
  const failed = !settings && !pending
  const status = pending ?? (saved && (enabled ? "git.enabled" : "git.disabled"))
  const availability = (
    <Badge size="2" highContrast color={enabled ? "green" : "gray"}>
      {t(enabled ? "git.available" : "common.disabled")}
    </Badge>
  )
  return (
    <div className="git-settings">
      <p>{t("git.summary")}</p>
      <div className="admin-notice">
        {(error || failed) && (
          <Text as="p" role="alert" color="red" highContrast>
            {error && t(error)}
            {failed && <span>{t("git.loadFailed")}</span>}
          </Text>
        )}
        <Text as="p" role="status" color="green" highContrast>
          {status && t(status)}
        </Text>
      </div>
      {failed && (
        <Button
          id="git-reload"
          ref={action}
          type="button"
          disabled={busy}
          onClick={() => {
            restoreFocus.current = true
            void requests.current?.run()
          }}
        >
          {t("git.reload")}
        </Button>
      )}
      {settings && (
        <section className="git-panel" aria-busy={locked} aria-labelledby="git-tools">
          <div className="git-control">
            <span className="git-symbol">
              <GitIcon />
            </span>
            <div>
              <Heading as="h2" id="git-tools">
                {t("git.tools")}
              </Heading>
              <p id="git-hint">{t(enabled ? "git.onHint" : "git.offHint")}</p>
            </div>
            <label htmlFor="git-switch">
              {t(enabled ? "common.enabled" : "common.disabled")}
              <Switch
                id="git-switch"
                ref={action}
                size="3"
                aria-label={t("git.toggle")}
                aria-describedby="git-hint"
                checked={settings.enabled}
                disabled={locked}
                onCheckedChange={() => setConfirm(true)}
              />
            </label>
          </div>
          <div className="git-row">
            <DownloadIcon aria-hidden />
            <div>
              <h3>{t("git.clone")}</h3>
              <p>
                <Message id="git.cloneHint" values={{ workspace: <code>/workspace</code> }} />
              </p>
            </div>
            {availability}
          </div>
          <div className="git-row">
            <FileTextIcon aria-hidden />
            <div>
              <h3>{t("git.local")}</h3>
              <p>{t("git.localHint")}</p>
            </div>
            {availability}
          </div>
          <div className="git-retention">
            <InfoCircledIcon aria-hidden />
            {t("git.retained")}
          </div>
        </section>
      )}
      <GitLimits />
      {confirm && settings && (
        <AlertDialog.Root
          open
          onOpenChange={() => {
            restoreFocus.current = true
            setConfirm(false)
          }}
        >
          <AlertDialog.Content className="git-dialog" maxWidth="29rem">
            <AlertDialog.Title>
              {t(enabled ? "git.disableTitle" : "git.enableTitle")}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t(enabled ? "git.disableImpact" : "git.enableImpact")}
              <span>{t(enabled ? "git.disableNote" : "git.enableNote")}</span>
            </AlertDialog.Description>
            <Flex gap="2" wrap="wrap" justify="end" mt="4">
              <AlertDialog.Cancel>
                <Button variant="soft" color="gray">
                  {t("common.cancel")}
                </Button>
              </AlertDialog.Cancel>
              <AlertDialog.Action>
                <Button
                  id="git-confirm"
                  color="green"
                  disabled={locked}
                  onClick={() => requests.current?.run(settings)}
                >
                  {t(enabled ? "git.disable" : "git.enable")}
                </Button>
              </AlertDialog.Action>
            </Flex>
          </AlertDialog.Content>
        </AlertDialog.Root>
      )}
    </div>
  )
}
