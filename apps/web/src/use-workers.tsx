import type { WorkerAction, WorkerSettings } from "@narumitw/rise-contracts"
import { Button, Text } from "@radix-ui/themes"
import { useCallback, useEffect, useState } from "react"
import { post, request } from "./auth"
import { type MessageId, useMessage } from "./i18n"

export function useWorkers(onExpired: () => void) {
  const t = useMessage()
  const [settings, setSettings] = useState<WorkerSettings>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageId>()
  const [status, setStatus] = useState<MessageId>()

  const run = useCallback(
    async (action?: WorkerAction, signal?: AbortSignal) => {
      if (!signal) {
        setBusy(true)
        setStatus(undefined)
      }
      try {
        const result = action
          ? await post<WorkerSettings>("/api/workers", action)
          : await request<WorkerSettings>("/api/workers", { signal })
        if (signal?.aborted) return
        // Keep enrollment secrets out of the settings snapshot, including during refreshes.
        const { registration, ...snapshot } = result
        if (action?.action === "enroll" && !registration) throw new Error("Missing registration")
        setSettings(snapshot)
        setError(undefined)
        if (action && action.action !== "enroll") setStatus(`workers.${action.action}Success`)
        return { registration }
      } catch (err) {
        if (signal?.aborted) return
        if (err instanceof Response && err.status === 401) onExpired()
        else if (err instanceof Response && err.status === 409 && action?.action === "create")
          setError("workers.duplicate")
        else if (err instanceof Response && err.status === 409 && action?.action === "deletePool")
          setError("workers.poolInUse")
        else setError("admin.failed")
      } finally {
        if (!signal) setBusy(false)
      }
    },
    [onExpired],
  )

  useEffect(() => {
    const controller = new AbortController()
    run(undefined, controller.signal)
    return () => controller.abort()
  }, [run])

  const notice = error ? (
    <Text as="p" role="alert" color="red" highContrast>
      {t(error)}{" "}
      <Button type="button" variant="soft" disabled={busy} onClick={() => run()}>
        {t(settings ? "workers.refresh" : "auth.retry")}
      </Button>
    </Text>
  ) : (
    <Text as="p" role="status" size="2" color="green" highContrast>
      {!settings ? t("auth.loading") : busy ? t("common.processing") : status && t(status)}
    </Text>
  )
  return { settings, busy, notice, run }
}
