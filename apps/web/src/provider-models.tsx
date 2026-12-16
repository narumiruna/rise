import { Combobox } from "@base-ui/react/combobox"
import type { AgentModel, AgentPolicy, AgentProvider } from "@narumitw/rise-contracts"
import {
  CheckIcon,
  ChevronDownIcon,
  Cross2Icon,
  MagnifyingGlassIcon,
  PlusIcon,
} from "@radix-ui/react-icons"
import { Badge, Button, Flex, Text } from "@radix-ui/themes"
import { useRef, useState } from "react"
import { useIntl } from "react-intl"
import { useMessage } from "./i18n"
import { levelName, sameModel } from "./model-policy"

function Catalog({
  provider,
  allowed,
  disabled,
  onChange,
}: {
  provider: AgentProvider
  allowed: AgentModel[]
  disabled: boolean
  onChange(items: AgentModel[]): void
}) {
  const t = useMessage()
  const intl = useIntl()
  const container = useRef<HTMLDivElement>(null)
  const [modelId, setModelId] = useState("")
  const [filtering, setFiltering] = useState(false)
  const selected = provider.models.find((model) => model.id === modelId)
  const choice = !filtering && selected
  const item = { provider: provider.id, modelId }
  const added = allowed.some((m) => sameModel(m, item))
  return (
    <div className="catalog" ref={container}>
      <Combobox.Root
        items={provider.models}
        value={selected ?? null}
        onValueChange={(model) => setModelId(model?.id ?? "")}
        onInputValueChange={(_, details) => setFiltering(details.reason === "input-change")}
        onOpenChange={(open) => {
          if (!open) setFiltering(false)
        }}
        isItemEqualToValue={(a, b) => a.id === b.id}
        itemToStringLabel={({ name, id }) => (name === id ? name : `${name} · ${id}`)}
        itemToStringValue={(model) => model.id}
        disabled={disabled}
        autoHighlight
      >
        <div>
          <label htmlFor="catalog-model">{t("models.providerModels")}</label>
          <Combobox.InputGroup className="model-combo">
            <MagnifyingGlassIcon aria-hidden />
            <Combobox.Input
              id="catalog-model"
              placeholder={t("models.searchPlaceholder")}
              autoCapitalize="none"
              spellCheck={false}
            />
            <Combobox.Clear aria-label={t("models.clearSelection")}>
              <Cross2Icon aria-hidden />
            </Combobox.Clear>
            <Combobox.Trigger aria-label={t("models.showList")}>
              <ChevronDownIcon aria-hidden />
            </Combobox.Trigger>
          </Combobox.InputGroup>
        </div>
        <Combobox.Portal container={container}>
          <Combobox.Positioner sideOffset={5} className="model-menu">
            <Combobox.Popup className="model-popup">
              <Combobox.Empty className="model-empty">{t("models.noMatches")}</Combobox.Empty>
              <Combobox.List aria-label={t("models.providerModels")}>
                {(model: AgentProvider["models"][number]) => (
                  <Combobox.Item key={model.id} value={model} className="model-option">
                    <span>
                      {model.name}
                      {model.name !== model.id && <small> {model.id}</small>}
                    </span>
                    <Combobox.ItemIndicator>
                      <CheckIcon aria-hidden />
                    </Combobox.ItemIndicator>
                  </Combobox.Item>
                )}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
      <Text as="p" size="2" color="gray" role="status">
        {!provider.source
          ? t("models.connectFirst")
          : choice &&
            (added
              ? t("models.alreadyAllowed")
              : t("models.supportedLevels", {
                  levels: intl.formatList(
                    choice.thinkingLevels.map((level) => levelName(level, t)),
                  ),
                }))}
      </Text>
      <Flex gap="2" wrap="wrap">
        <Button
          type="button"
          variant="soft"
          disabled={disabled || !provider.source || !choice || added}
          onClick={() => onChange([...allowed, item])}
        >
          <PlusIcon aria-hidden />
          {t("models.addToAllowlist")}
        </Button>
      </Flex>
    </div>
  )
}

export function ProviderModels({
  id,
  provider,
  policy,
  disabled,
  onChange,
}: {
  id: string
  provider?: AgentProvider
  policy: AgentPolicy
  disabled: boolean
  onChange(items: AgentModel[]): void
}) {
  const t = useMessage()
  const { current, allowed } = policy
  const catalog = provider?.models ?? []
  const connected = provider?.source && !provider.unavailable
  const short = catalog.length <= 6
  const chosen = allowed.filter((item) => item.provider === id)
  const ids = new Set([
    ...(short && connected ? catalog.map((model) => model.id) : []),
    ...chosen.map((item) => item.modelId),
  ])

  return (
    <>
      {!provider && (
        <Text as="p" color="orange" highContrast size="2">
          {t("models.removeInvalid")}
        </Text>
      )}
      {connected && !catalog.length && (
        <Text as="p" size="2">
          {t("models.addModelIds")}
        </Text>
      )}
      {ids.size > 0 && (
        <div className="model-checklist">
          {Array.from(ids, (modelId) => {
            const item = { provider: id, modelId }
            const model = catalog.find((m) => m.id === modelId)
            const selected = sameModel(item, current)
            const checked = chosen.some((m) => sameModel(m, item))
            return (
              <label className="model-check" key={modelId}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled || selected}
                  onChange={() =>
                    onChange(
                      checked ? allowed.filter((m) => !sameModel(m, item)) : [...allowed, item],
                    )
                  }
                />
                <span title={modelId}>
                  {model?.name ?? modelId}
                  {!model && <small>{t("models.notFound")}</small>}
                  {model &&
                    model.name !== modelId &&
                    (!short || catalog.some((m) => m.name === model.name && m.id !== modelId)) && (
                      <small>{modelId}</small>
                    )}
                </span>
                {selected && <Badge color="green">{t("models.selected")}</Badge>}
              </label>
            )
          })}
        </div>
      )}
      {provider && !provider.unavailable && catalog.length > 0 && (
        <details open={!short && !!connected}>
          <summary>{t("models.searchCount", { count: catalog.length })}</summary>
          <Catalog provider={provider} allowed={allowed} disabled={disabled} onChange={onChange} />
        </details>
      )}
    </>
  )
}
