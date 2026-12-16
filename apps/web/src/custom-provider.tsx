import type { AgentPolicy, AgentProvider, AgentSettings } from "@narumitw/rise-contracts"
import { Badge, Button, Code, Flex, Heading, Text, TextArea, TextField } from "@radix-ui/themes"
import { useState } from "react"
import { useIntl } from "react-intl"
import type { ProviderActions } from "./agent-settings"
import { Message, type MessageId, useMessage } from "./i18n"
import { ConfirmRemoval } from "./provider-connection"

export type CustomDraft = { id: string; name: string; endpoint: string; models: string }

function approved(value: string, origins: string[]) {
  try {
    const url = new URL(value)
    return (
      url.protocol === "https:" &&
      origins.includes(url.origin) &&
      /^\/(?:[\w.-]+(?:\/[\w.-]+)*)?$/.test(url.pathname) &&
      value === url.origin + (url.pathname === "/" ? "" : url.pathname)
    )
  } catch {
    return false
  }
}

export function CustomEditor({
  active,
  provider,
  settings,
  policy,
  draft,
  busy,
  onDiscover,
  onProvider,
  onEdit,
  onFinish,
}: ProviderActions & {
  active: boolean
  provider?: AgentProvider
  settings: AgentSettings
  policy: AgentPolicy
  draft?: CustomDraft
  onEdit(value?: CustomDraft): void
  onFinish(id?: string): void
}) {
  const t = useMessage()
  const intl = useIntl()
  const [discovery, setDiscovery] = useState<{ provider: AgentProvider; ids: string[] }>()
  const [error, setError] = useState<{ field: string; message: MessageId }>()
  const { customOrigins } = settings
  const value = draft ?? {
    id: provider?.id ?? "",
    name: provider?.name ?? "",
    endpoint: provider?.endpoint ?? "",
    models: provider?.models.map((m) => m.id).join("\n") ?? "",
  }
  const { id, name, endpoint, models } = value
  const changed = provider && provider.endpoint !== endpoint
  const modelIds = [
    ...new Set(
      models
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ]
  const references = [...settings.allowed, ...policy.allowed].filter(
    (m) => m.provider === provider?.id,
  )
  const blocked = references.some((m) => !modelIds.includes(m.modelId))
  const results = discovery && discovery.provider === provider && !changed ? discovery.ids : []
  function update(patch: Partial<CustomDraft>) {
    if (patch.endpoint !== undefined) setDiscovery(undefined)
    setError(undefined)
    onEdit({ ...value, ...patch })
  }
  function invalid(field: string, message: MessageId) {
    setError({ field, message })
    document.getElementById(field)?.focus()
  }

  return (
    <div className="agent-group">
      <Flex gap="2" wrap="wrap" align="center">
        <Heading as="h4" size="3">
          {t("custom.title")}
        </Heading>
        {draft && <Badge color="orange">{t("common.unsaved")}</Badge>}
      </Flex>
      {!customOrigins.length ? (
        <Text as="p" size="2">
          <Message
            id="custom.noOrigins"
            values={{ variable: <Code>CUSTOM_PROVIDER_ORIGINS</Code> }}
          />
        </Text>
      ) : (
        <form
          className="custom-fields"
          aria-label={t("custom.title")}
          method="post"
          onSubmit={async (event) => {
            event.preventDefault()
            if (busy || blocked) return
            if (!provider && settings.providers.some((p) => p.id === id))
              return invalid("custom-id", "custom.idTaken")
            if (!approved(endpoint, customOrigins))
              return invalid("custom-endpoint", "custom.invalidEndpoint")
            if (
              modelIds.length > 100 ||
              modelIds.some((m) => !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/.test(m))
            )
              return invalid("custom-models", "custom.invalidModels")
            const saved = await onProvider(
              { action: "save", provider: { id, name: name.trim(), endpoint, modelIds } },
              changed ? "custom.endpointSaved" : { id: "custom.saved", values: { name } },
            )
            if (saved) onFinish(id)
          }}
        >
          <Text as="p" size="2" color="gray">
            {t("custom.hint")}
          </Text>
          <label htmlFor="custom-id">
            {t("custom.providerId")}
            <TextField.Root
              id="custom-id"
              name="id"
              required
              maxLength={48}
              pattern="[a-z][a-z0-9\-]{0,47}"
              value={id}
              readOnly={!!provider || busy}
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => update({ id: event.target.value })}
              aria-invalid={error?.field === "custom-id"}
              aria-describedby="custom-id-note custom-error"
            />
          </label>
          <Text as="p" id="custom-id-note" size="2" color="gray">
            {t("custom.idHint")}
          </Text>
          <label htmlFor="custom-name">
            {t("custom.displayName")}
            <TextField.Root
              id="custom-name"
              name="name"
              required
              maxLength={80}
              pattern=".*\S.*"
              value={name}
              readOnly={busy}
              onChange={(event) => update({ name: event.target.value })}
            />
          </label>
          <label htmlFor="custom-endpoint">
            {t("custom.endpoint")}
            <TextField.Root
              id="custom-endpoint"
              name="endpoint"
              type="url"
              required
              maxLength={512}
              placeholder={`${customOrigins[0]}/v1`}
              spellCheck={false}
              autoComplete="off"
              readOnly={busy}
              value={endpoint}
              onChange={(event) => update({ endpoint: event.target.value })}
              aria-invalid={error?.field === "custom-endpoint"}
              aria-describedby="custom-origin-note custom-error"
            />
          </label>
          <Text as="p" id="custom-origin-note" size="2" color="gray">
            {t("custom.originHint", { origins: intl.formatList(customOrigins) })}
          </Text>
          {changed && (
            <label className="endpoint-warning" key={endpoint}>
              <input name="confirm" type="checkbox" required disabled={busy} />
              {t("custom.changeWarning", { current: String(settings.current.provider === id) })}
            </label>
          )}
          <label htmlFor="custom-models">
            {t("custom.modelIds")}
            <TextArea
              id="custom-models"
              name="models"
              rows={3}
              spellCheck={false}
              resize="vertical"
              autoCapitalize="none"
              value={models}
              readOnly={busy}
              onChange={(event) => update({ models: event.target.value })}
              aria-invalid={error?.field === "custom-models"}
              aria-describedby="custom-model-note custom-error"
            />
          </label>
          <Text as="p" id="custom-model-note" size="2" color="gray">
            {t("custom.modelHint")}
          </Text>
          {provider && (
            <Button
              type="button"
              variant="outline"
              disabled={busy || !provider.source || !!changed || !!provider.unavailable}
              onClick={() => {
                setDiscovery(undefined)
                onDiscover(provider, (ids) => setDiscovery({ provider, ids }))
              }}
            >
              {t("custom.discover")}
            </Button>
          )}
          {results.length > 0 && (
            <label htmlFor="discovered-model">
              {t("custom.results")}
              <select
                name="discovered"
                id="discovered-model"
                disabled={busy}
                value=""
                onChange={(event) =>
                  update({ models: [...modelIds, event.target.value].join("\n") })
                }
              >
                <option value="" disabled>
                  {t("custom.chooseModel")}
                </option>
                {results.map((model) => (
                  <option key={model} disabled={modelIds.includes(model)} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Text as="p" size="2" role="alert" color="red" id="custom-error">
            {error && t(error.message)}
          </Text>
          {blocked && (
            <Text as="p" size="2" color="orange" highContrast>
              {t("custom.modelBlocked")}
            </Text>
          )}
          <Flex gap="2" wrap="wrap">
            <Button type="submit" disabled={busy || blocked || (!!provider && !draft)}>
              {t("custom.save")}
            </Button>
            {draft && (
              <Button
                type="button"
                variant="soft"
                color="gray"
                disabled={busy}
                onClick={() => {
                  setError(undefined)
                  onEdit()
                }}
              >
                {t("custom.discard")}
              </Button>
            )}
          </Flex>
        </form>
      )}
      {active && provider && (
        <>
          <ConfirmRemoval
            label={t("custom.remove")}
            description={t("custom.removeWarning", { name: provider.name })}
            disabled={busy || !!references.length}
            onConfirm={async () => {
              if (
                await onProvider(
                  { action: "remove", id: provider.id },
                  { id: "custom.removed", values: { name: provider.name } },
                )
              )
                onFinish()
            }}
          />
          {!!references.length && (
            <Text as="p" size="2" color="gray">
              {t("custom.removeBlocked")}
            </Text>
          )}
        </>
      )}
    </div>
  )
}
