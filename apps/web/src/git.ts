import type { GitSettings } from "@narumitw/rise-contracts"
import type { MessageId } from "./i18n"

export type GitView = {
  settings?: GitSettings
  pending?: "auth.loading" | "git.saving"
  error?: MessageId
  saved?: boolean
}

// Allow one request at a time. Leaving the page invalidates late errors and follow-up reads.
export function gitRequests(
  request: (path: string, options: RequestInit) => Promise<GitSettings>,
  update: (view: GitView) => void,
  onExpired: () => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  let running = false

  async function send(current?: GitSettings, error?: MessageId): Promise<void> {
    update({ settings: current, pending: current ? "git.saving" : "auth.loading", error })
    try {
      const settings = await request(
        "/api/agent/git",
        current
          ? {
              signal,
              method: "PUT",
              body: JSON.stringify({ enabled: !current.enabled, revision: current.revision }),
            }
          : { signal },
      )
      if (signal.aborted) return
      if (
        typeof settings?.enabled !== "boolean" ||
        !Number.isSafeInteger(settings.revision) ||
        settings.revision < 0 ||
        (current &&
          (settings.enabled === current.enabled || settings.revision !== current.revision + 1))
      ) {
        throw new Error("Invalid Git settings")
      }
      update({ settings, error, saved: !!current })
    } catch (err) {
      if (signal.aborted) return
      const status = err instanceof Response ? err.status : 0
      if (status === 401) return onExpired()
      if (!current) return update({ error })
      if ([400, 403, 405, 429].includes(status)) {
        return update({ settings: current, error: "git.saveFailed" })
      }
      // A conflict or lost response invalidates the old revision. Read once, never replay the PUT.
      return send(undefined, status === 409 ? "git.conflict" : "git.unknown")
    }
  }

  return {
    async run(current?: GitSettings) {
      if (running || signal.aborted) return
      running = true
      try {
        await send(current)
      } finally {
        running = false
      }
    },
    abort: () => controller.abort(),
  }
}
