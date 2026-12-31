import type { AgentProvider, AgentSettings, ProviderLogin } from "@narumitw/rise-contracts"
import { ExternalLinkIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Code, Flex, Heading, Text, TextField } from "@radix-ui/themes"
import { useIntl } from "react-intl"
import type { ProviderActions } from "./agent-settings"
import { Message, useMessage } from "./i18n"

export function ConnectionStatus({ provider }: { provider: AgentProvider }) {
  const t = useMessage()
  if (provider.unavailable) return <Badge color="orange">{t("connection.unsupported")}</Badge>
  if (provider.credentialUnreadable)
    return <Badge color="orange">{t("connection.unreadable")}</Badge>
  return provider.source ? (
    <Badge color="green">{t("connection.configured")}</Badge>
  ) : (
    <Badge color="gray">{t("connection.notConfigured")}</Badge>
  )
}

export function ConfirmRemoval({
  label,
  description,
  disabled,
  onConfirm,
}: {
  label: string
  description: string
  disabled: boolean
  onConfirm(): void
}) {
  const t = useMessage()
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger>
        <Button type="button" color="red" variant="outline" disabled={disabled}>
          {label}
        </Button>
      </AlertDialog.Trigger>
      <AlertDialog.Content maxWidth="28rem" className="provider-confirm">
        <AlertDialog.Title>{t("connection.confirmTitle", { label })}</AlertDialog.Title>
        <AlertDialog.Description>{description}</AlertDialog.Description>
        <Flex gap="3" justify="end" mt="4" wrap="wrap">
          <AlertDialog.Cancel>
            <Button variant="soft" color="gray">
              {t("common.cancel")}
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button color="red" onClick={onConfirm}>
              {t("connection.confirmAction", { label })}
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
  )
}

function DeviceLogin({
  login,
  busy,
  onProvider,
}: Pick<ProviderActions, "busy" | "onProvider"> & { login: ProviderLogin }) {
  const t = useMessage()
  const intl = useIntl()
  const url = login.url && /^https:\/\//i.test(login.url) ? login.url : undefined
  return (
    <div className="device-login">
      <div role="status">
        {login.state === "starting" ? (
          t("connection.gettingCode")
        ) : login.code && url && login.expiresAt > Date.now() ? (
          <>
            <Text as="p" size="2">
              {t("connection.codeHint")}
            </Text>
            <Code className="device-code" size="5">
              {login.code}
            </Code>
            <Text as="p" size="2">
              {t("connection.authorizeBy", {
                time: intl.formatTime(login.expiresAt, {
                  hour: "numeric",
                  minute: "2-digit",
                  second: "2-digit",
                }),
              })}
            </Text>
            <Button asChild mt="3">
              <a href={url} target="_blank" rel="noopener noreferrer">
                {t("connection.authorize")}
                <ExternalLinkIcon aria-hidden />
              </a>
            </Button>
          </>
        ) : (
          t("connection.codeUnavailable")
        )}
      </div>
      <Button
        type="button"
        variant="soft"
        mt="3"
        disabled={busy}
        onClick={() =>
          onProvider(
            { action: "cancel", id: login.provider, operationId: login.id },
            "connection.canceled",
          )
        }
      >
        {t("connection.cancel")}
      </Button>
    </div>
  )
}

export const sources = {
  binding: "connection.bindingNoKey",
  secret: "connection.secret",
  apiKey: "connection.savedKey",
  oauth: "connection.oauth",
} as const

export function Connection({
  provider,
  settings,
  active,
  busy,
  endpointChanged,
  onProvider,
  onCheck,
}: ProviderActions & {
  provider: AgentProvider
  settings: AgentSettings
  active: boolean
  endpointChanged: boolean
}) {
  const t = useMessage()
  const {
    id,
    name,
    source,
    unavailable,
    apiKey,
    oauth,
    secretAvailable,
    missingSecret,
    credentialUnreadable,
  } = provider
  const { encryptionAvailable, login } = settings
  const pending = login && login.state !== "failed" ? login : null
  const current = settings.current.provider === id
  const locked = busy || endpointChanged
  return (
    <div className="agent-group">
      <Heading as="h4" size="3">
        {t("connection.method")}
      </Heading>
      {unavailable && (
        <Text as="p" lang="en" color="orange" highContrast size="2">
          {unavailable}
        </Text>
      )}
      {credentialUnreadable && (
        <Text as="p" color="orange" highContrast size="2">
          <Message
            id="connection.recoverCredentials"
            values={{ key: <Code>ENCRYPTION_KEY</Code> }}
          />
        </Text>
      )}
      {source && (
        <Text as="p" size="2">
          {t("connection.currentSource", { source: t(sources[source]) })}
        </Text>
      )}
      {!unavailable && (
        <Text as="p" size="2" color="gray">
          {t("connection.checkHint")}
        </Text>
      )}
      <Flex gap="2" wrap="wrap">
        {!unavailable && (
          <Button
            type="button"
            variant="outline"
            disabled={locked}
            onClick={() => onCheck(provider)}
          >
            {t("connection.check")}
          </Button>
        )}
        {active && source !== "binding" && (source || credentialUnreadable) && (
          <ConfirmRemoval
            label={t("connection.disconnect")}
            disabled={locked}
            description={t("connection.disconnectWarning", {
              name,
              unreadable: String(!!credentialUnreadable),
              current: String(current),
            })}
            onConfirm={() =>
              onProvider(
                { action: "disconnect", id },
                { id: "connection.disconnected", values: { name } },
              )
            }
          />
        )}
      </Flex>
      {endpointChanged && (
        <Text as="p" color="orange" highContrast size="2">
          {t("connection.endpointChanged")}
        </Text>
      )}
      {!unavailable && !credentialUnreadable && source !== "binding" && (
        <>
          {!encryptionAvailable && (apiKey || oauth) && (
            <Text as="p" size="2">
              <Message
                id="connection.encryptionRequired"
                values={{ key: <Code>ENCRYPTION_KEY</Code> }}
              />
            </Text>
          )}
          {missingSecret && !secretAvailable && (
            <Text as="p" size="2" color="gray">
              <Message
                id="connection.secretHint"
                values={{ secret: <Code>{missingSecret}</Code> }}
              />
            </Text>
          )}
          {source && (apiKey || secretAvailable) && (
            <Text as="p" size="2" color="gray">
              {t("connection.replaceWarning", { current: String(current) })}
            </Text>
          )}
          {secretAvailable && source !== "secret" && (
            <Button
              type="button"
              variant="soft"
              disabled={locked || pending?.provider === id}
              onClick={() =>
                onProvider(
                  { action: "useSecret", id },
                  { id: "connection.secretSelected", values: { name } },
                )
              }
            >
              {t("connection.useSecret")}
            </Button>
          )}
          {login?.provider === id && login.state === "failed" && (
            <Text as="p" size="2" color="red" role="alert">
              {t("connection.loginFailed")}
            </Text>
          )}
          {pending?.provider === id ? (
            active && <DeviceLogin login={pending} busy={busy} onProvider={onProvider} />
          ) : (
            <>
              {oauth &&
                encryptionAvailable &&
                (!source ? (
                  <Button
                    type="button"
                    variant="soft"
                    disabled={locked || !!pending}
                    onClick={() => onProvider({ action: "login", id })}
                  >
                    {t("connection.deviceLogin")}
                  </Button>
                ) : (
                  <Text as="p" size="2" color="gray">
                    {t("connection.reconnectHint")}
                  </Text>
                ))}
              {active && apiKey && encryptionAvailable && !endpointChanged && (
                <form
                  method="post"
                  autoComplete="off"
                  aria-label={t("connection.setKey")}
                  key={`${source}:${provider.endpoint}`}
                  onSubmit={(event) => {
                    event.preventDefault()
                    const form = event.currentTarget
                    const key = String(new FormData(form).get("key")).trim()
                    form.reset()
                    if (key && !locked)
                      void onProvider(
                        { action: "setKey", id, key, endpoint: provider.endpoint },
                        { id: "connection.keySaved", values: { name } },
                      )
                  }}
                >
                  {provider.endpoint && (
                    <Text as="p" size="2" mb="2" color="orange" highContrast id="key-risk">
                      <Message
                        id="custom.keyRisk"
                        values={{ endpoint: <Code>{provider.endpoint}</Code> }}
                      />
                    </Text>
                  )}
                  <Flex gap="2" wrap="wrap" align="end">
                    <label htmlFor="provider-key">
                      {t(source ? "connection.newKey" : "connection.apiKey")}
                      <TextField.Root
                        type="password"
                        id="provider-key"
                        name="key"
                        required
                        pattern=".*\S.*"
                        maxLength={8192}
                        autoComplete="off"
                        spellCheck={false}
                        readOnly={busy}
                        aria-describedby={provider.endpoint ? "key-risk key-note" : "key-note"}
                      />
                    </label>
                    <Button type="submit" disabled={busy}>
                      {t(source ? "connection.replaceKey" : "connection.saveKey")}
                    </Button>
                  </Flex>
                  <Text as="p" size="2" mt="2" color="gray" id="key-note">
                    {t("connection.keyHint")}
                  </Text>
                </form>
              )}
            </>
          )}
          {!apiKey && !oauth && !secretAvailable && !missingSecret && !source && (
            <Text as="p" size="2">
              {t("connection.noMethod")}
            </Text>
          )}
        </>
      )}
    </div>
  )
}
