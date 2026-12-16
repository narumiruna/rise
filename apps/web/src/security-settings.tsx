import type { AdminStatus } from "@narumitw/rise-contracts"
import { LockClosedIcon, PlusIcon } from "@radix-ui/react-icons"
import { Button, Flex, Heading, Switch, Text, TextField } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { useIntl } from "react-intl"
import { type Access, auth, canRegister, canVerify, passkey, recovery } from "./auth"
import { Message, type MessageId, useMessage } from "./i18n"
import { PasskeyIcon, ShieldIcon } from "./security-icons"
import { TokenField, takeToken } from "./token-field"
import "./security-settings.css"

type Props = {
  access: Access
  busy: boolean
  onUpdate(action: () => Promise<AdminStatus>, message: MessageId): Promise<boolean>
}

type Confirmation =
  | { action: "enable" | "disable" | "reauth" }
  | { action: "remove"; id: string; name: string; position: number | undefined }

function passkeyLabel(
  t: ReturnType<typeof useMessage>,
  name: string,
  position: number | undefined,
) {
  return position === undefined ? name : t("security.numberedName", { name, position })
}

function DateTime({ value }: { value: number }) {
  const intl = useIntl()
  return (
    <time dateTime={new Date(value).toISOString()}>
      {intl.formatDate(value, { dateStyle: "medium", timeStyle: "short" })}
    </time>
  )
}

function VerifyDialog({
  access,
  busy,
  onUpdate,
  confirmation,
  onClose,
}: Props & {
  confirmation: Confirmation
  onClose(): void
}) {
  const t = useMessage()
  const dialog = useRef<HTMLDialogElement>(null)
  const {
    tokenEnabled,
    session: { passkeys },
  } = access
  const { action } = confirmation
  const canChoose = tokenEnabled && (action === "remove" || action === "reauth")
  const hasPasskey = canVerify && passkeys.length > 0
  const [preferToken, setPreferToken] = useState(false)
  const useToken = canChoose && (preferToken || !hasPasskey)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const { title, description, label, success } = (
    {
      disable: {
        title: "security.disableTitle",
        description: "security.disableDescription",
        label: "security.verifyDisable",
        success: "security.tokenDisabled",
      },
      enable: {
        title: "security.enableTitle",
        description: "security.enableDescription",
        label: "security.verifyEnable",
        success: "security.tokenEnabled",
      },
      reauth: {
        title: "security.reauthTitle",
        description: "security.reauthDescription",
        label: "security.verify",
        success: passkeys.length ? "security.verifiedAdd" : "security.verifiedCreate",
      },
      remove: {
        title: "security.removeTitle",
        description: "security.removeDescription",
        label: "security.verifyRemove",
        success: passkeys.length === 1 ? "security.lastRemoved" : "security.removed",
      },
    } as const
  )[action]

  return (
    <dialog
      className="security-dialog"
      ref={dialog}
      aria-labelledby="verify-title"
      aria-describedby="verify-hint"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault()
      }}
    >
      <Heading as="h1" size="5" id="verify-title">
        {confirmation.action === "remove"
          ? t(title, { name: passkeyLabel(t, confirmation.name, confirmation.position) })
          : t(title)}
      </Heading>
      <p id="verify-hint">
        {t(description)}
        {action === "remove" && passkeys.length === 1 && (
          <>
            {" "}
            <strong>{t("security.lastWarning")}</strong>
          </>
        )}
      </p>
      <form
        method="post"
        aria-busy={busy}
        onSubmit={async (event) => {
          event.preventDefault()
          if (busy) return
          const token = useToken ? takeToken(event.currentTarget) : undefined
          const updated = await onUpdate(() => {
            if (confirmation.action === "remove") {
              const { id } = confirmation
              return token === undefined
                ? passkey({ action: "remove", id })
                : auth("remove", { id, token })
            }
            return token === undefined
              ? passkey({ action: confirmation.action })
              : auth("token", { token })
          }, success)
          requestAnimationFrame(() => {
            if (!dialog.current) return
            dialog.current.close()
            if (action === "remove" && updated) document.getElementById("page-heading")?.focus()
          })
        }}
      >
        {useToken && <TokenField busy={busy} hint="verify-hint" />}
        <Flex align="center" justify="end" gap="3" wrap="wrap" mt="4">
          <Button
            type="button"
            variant="outline"
            color="gray"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            color={action === "disable" || action === "remove" ? "red" : "teal"}
            disabled={busy}
          >
            {!useToken && <PasskeyIcon />}
            {t(busy ? "security.verifying" : label)}
          </Button>
        </Flex>
        {canChoose && hasPasskey && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setPreferToken(!useToken)
              if (!useToken)
                requestAnimationFrame(() => dialog.current?.querySelector("input")?.focus())
            }}
          >
            {t(useToken ? "auth.usePasskey" : "auth.useToken")}
          </Button>
        )}
      </form>
    </dialog>
  )
}

export function SecuritySettings({ access, busy, onUpdate }: Props) {
  const t = useMessage()
  const {
    tokenEnabled,
    session: { passkeys },
  } = access
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const lastRequired = !tokenEnabled && passkeys.length === 1
  const labeledKeys = passkeys.map((key, index) => {
    const duplicate = passkeys.some((other) => other.id !== key.id && other.name === key.name)
    const position = duplicate ? index + 1 : undefined
    return { ...key, position, label: passkeyLabel(t, key.name, position) }
  })

  return (
    <div className="security-settings">
      <section>
        <div className="security-row">
          <div>
            <Heading as="h2" size="4">
              <PasskeyIcon />
              {t("security.passkeys")}
            </Heading>
            <Text as="p" size="2">
              {t("security.passkeysHint")}
            </Text>
          </div>
          {canRegister && (
            <form
              className="passkey-form"
              method="post"
              onSubmit={async (event) => {
                event.preventDefault()
                if (busy) return
                const form = event.currentTarget
                const name = String(new FormData(form).get("name")).trim()
                const created = await onUpdate(async () => {
                  try {
                    return await passkey({ action: "register" }, name || undefined)
                  } catch (err) {
                    if (err instanceof Response && err.status === 403)
                      setConfirmation({ action: "reauth" })
                    throw err
                  }
                }, "security.created")
                if (created) form.reset()
              }}
            >
              <div>
                <label htmlFor="passkey-name">{t("security.name")}</label>
                <TextField.Root
                  id="passkey-name"
                  name="name"
                  readOnly={busy}
                  maxLength={32}
                  autoComplete="off"
                  placeholder={t("security.namePlaceholder")}
                />
              </div>
              <Button type="submit" disabled={busy}>
                <PlusIcon aria-hidden />
                {t(passkeys.length ? "security.add" : "security.create")}
              </Button>
            </form>
          )}
        </div>
        {!canRegister && (
          <Text as="p" size="2">
            {t("security.unsupported")}
          </Text>
        )}
        {!passkeys.length ? (
          <Text as="p" className="passkeys-empty" size="2">
            {t("security.empty")}
          </Text>
        ) : (
          <ul className="passkeys">
            {labeledKeys.map(({ id, name, position, label, createdAt, lastUsedAt }) => (
              <li key={id}>
                <span className="passkey-symbol">
                  <LockClosedIcon aria-hidden />
                </span>
                <div>
                  <strong>{label}</strong>
                  <Text as="p" size="2">
                    <span>
                      <Message
                        id="security.createdAt"
                        values={{ date: <DateTime value={createdAt} /> }}
                      />
                    </span>
                    <span>
                      {lastUsedAt === null ? (
                        t("security.unused")
                      ) : (
                        <Message
                          id="security.lastUsedAt"
                          values={{ date: <DateTime value={lastUsedAt} /> }}
                        />
                      )}
                    </span>
                  </Text>
                </div>
                <Button
                  type="button"
                  color="red"
                  variant="ghost"
                  aria-label={t("security.removeLabel", { name: label })}
                  disabled={busy || lastRequired || (!tokenEnabled && !canVerify)}
                  onClick={() => setConfirmation({ action: "remove", id, name, position })}
                >
                  {t("security.remove")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        {lastRequired && (
          <Text as="p" size="2">
            {t("security.lastRequired")}
          </Text>
        )}
      </section>

      <section>
        <div className="security-row">
          <Heading as="h2" size="4" id="token-title">
            <LockClosedIcon aria-hidden />
            {t("auth.token")}
          </Heading>
          <Flex align="center" gap="3">
            <Text size="2">{t(tokenEnabled ? "common.enabled" : "common.disabled")}</Text>
            <Switch
              size="3"
              aria-labelledby="token-title"
              aria-describedby="token-hint"
              checked={tokenEnabled}
              disabled={busy || !canVerify || !passkeys.length}
              onCheckedChange={() =>
                setConfirmation({ action: tokenEnabled ? "disable" : "enable" })
              }
            />
          </Flex>
        </div>
        <Text as="p" id="token-hint" size="2">
          {t(tokenEnabled ? "security.tokenOnHint" : "security.tokenOffHint")}{" "}
          {t(
            !passkeys.length
              ? "security.tokenNeedsPasskey"
              : !canVerify
                ? "security.tokenNeedsDevice"
                : "security.tokenNeedsVerification",
          )}
        </Text>
      </section>
      <section>
        <Heading as="h2" size="4">
          <ShieldIcon />
          {t("auth.noPasskey")}
        </Heading>
        <Text as="p" size="2">
          {t(tokenEnabled ? "security.recoveryToken" : recovery)}
        </Text>
      </section>
      {confirmation && (
        <VerifyDialog
          access={access}
          busy={busy}
          onUpdate={onUpdate}
          confirmation={confirmation}
          onClose={() => setConfirmation(undefined)}
        />
      )}
    </div>
  )
}
