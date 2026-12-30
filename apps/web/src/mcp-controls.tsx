import type { McpTool } from "@narumitw/rise-contracts"
import { ExclamationTriangleIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Flex, Heading } from "@radix-ui/themes"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { type MessageId, useMessage } from "./i18n"
import { mcpError } from "./mcp"

// Serialize actions within a view. Leaving it must also invalidate late redirects and saves.
export function useMcpRequest(onExpired: () => void) {
  const active = useRef(true)
  const running = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<MessageId>()
  useEffect(() => {
    active.current = true
    return () => {
      active.current = false
    }
  }, [])

  const run = useCallback(
    async <T,>(
      send: () => Promise<T>,
      receive: (value: T) => void,
      fail?: (message: MessageId) => void,
    ) => {
      if (running.current) return
      running.current = true
      setPending(true)
      setError(undefined)
      try {
        const result = await send()
        if (active.current) receive(result)
      } catch (err) {
        if (err instanceof Response && err.status === 401) return onExpired()
        const body = err instanceof Response ? await err.json().catch(() => null) : null
        if (active.current) {
          const message = mcpError(body?.error)
          setError(message)
          fail?.(message)
        }
      } finally {
        running.current = false
        setPending(false)
      }
    },
    [onExpired],
  )
  return { run, pending, error, setError }
}

export function Failure({
  message,
  reload,
  children,
}: {
  message: MessageId
  reload(): void
  children?: ReactNode
}) {
  const t = useMessage()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.focus(), [])
  return (
    <div className="mcp-note mcp-error" role="alert" tabIndex={-1} ref={ref}>
      <ExclamationTriangleIcon aria-hidden />
      <div>
        {t(message)}
        {message === "mcp.conflict" ? (
          <Button type="button" variant="outline" onClick={reload}>
            {t("mcp.reload")}
          </Button>
        ) : (
          children
        )}
      </div>
    </div>
  )
}

const hints = {
  read: ["mcp.read", "green"],
  write: ["mcp.write", "amber"],
  destructive: ["mcp.destructive", "orange"],
  unknown: ["mcp.unknown", "gray"],
} as const

function Impact() {
  const t = useMessage()
  return (
    <span className="mcp-note mcp-impact">
      <ExclamationTriangleIcon aria-hidden />
      <span>{t("mcp.impact")}</span>
    </span>
  )
}

export function Tools({ tools, dialog = false }: { tools?: McpTool[]; dialog?: boolean }) {
  const t = useMessage()
  return (
    <>
      <div className="mcp-bar">
        <Heading as="h2">{t("mcp.tools")}</Heading>
        {tools && <small>{t("mcp.count", { count: tools.length })}</small>}
      </div>
      {tools?.length ? (
        <ul className="mcp-tools" aria-label={t("mcp.tools")} tabIndex={dialog ? 0 : undefined}>
          {tools.map(({ name, description, hint }) => {
            const [label, color] = Object.hasOwn(hints, hint) ? hints[hint] : hints.unknown
            return (
              <li key={name}>
                <code>{name}</code>
                <span dir="auto">{description?.trim() || t("mcp.noDescription")}</span>
                <Badge color={color} highContrast>
                  {t(label)}
                </Badge>
              </li>
            )
          })}
        </ul>
      ) : (
        <p>{t(tools ? "mcp.noTools" : "mcp.toolsHint")}</p>
      )}
      {tools && !dialog && <Impact />}
    </>
  )
}

const confirmations = {
  enable: ["mcp.enable", "mcp.enableConfirm"],
  disable: ["mcp.disable", "mcp.disableConfirm"],
  save: ["mcp.saveOn", "mcp.saveConfirm"],
  saveOff: ["mcp.saveOff", "mcp.saveOffConfirm"],
  remove: ["mcp.remove", "mcp.removeConfirm"],
  disconnect: ["connection.disconnect", "mcp.disconnectConfirm"],
} as const

export function Confirmation({
  action,
  id,
  tools,
  onDismiss,
  onConfirm,
}: {
  action: keyof typeof confirmations
  id: string
  tools?: McpTool[]
  onDismiss(): void
  onConfirm(): void
}) {
  const t = useMessage()
  const [label, description] = confirmations[action]
  const danger = action === "remove" || action === "disconnect"
  return (
    <AlertDialog.Root open onOpenChange={onDismiss}>
      <AlertDialog.Content className="mcp-dialog" maxWidth={tools ? "44rem" : "30rem"}>
        <AlertDialog.Title>{t(label)}</AlertDialog.Title>
        <AlertDialog.Description>
          {t(description, { id })}
          {(action === "enable" || action === "save") && <Impact />}
        </AlertDialog.Description>
        {tools && <Tools tools={tools} dialog />}
        <Flex gap="2" wrap="wrap" justify="end" mt="4">
          <AlertDialog.Cancel>
            <Button variant="soft" color="gray">
              {t("common.cancel")}
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button color={danger ? "red" : "green"} onClick={onConfirm}>
              {t(label)}
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
  )
}
