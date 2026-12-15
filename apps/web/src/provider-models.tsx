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
          <label htmlFor="catalog-model">供應商模型</label>
          <Combobox.InputGroup className="model-combo">
            <MagnifyingGlassIcon aria-hidden />
            <Combobox.Input
              id="catalog-model"
              placeholder="搜尋模型名稱或 ID"
              autoCapitalize="none"
              spellCheck={false}
            />
            <Combobox.Clear aria-label="清除模型選擇">
              <Cross2Icon aria-hidden />
            </Combobox.Clear>
            <Combobox.Trigger aria-label="顯示模型清單">
              <ChevronDownIcon aria-hidden />
            </Combobox.Trigger>
          </Combobox.InputGroup>
        </div>
        <Combobox.Portal container={container}>
          <Combobox.Positioner sideOffset={5} className="model-menu">
            <Combobox.Popup className="model-popup">
              <Combobox.Empty className="model-empty">找不到符合的模型</Combobox.Empty>
              <Combobox.List aria-label="供應商模型">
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
          ? "請先連線，再加入允許清單。"
          : choice &&
            (added
              ? "已在允許清單中。"
              : `支援的推理等級：${choice.thinkingLevels.map(levelName).join("、")}`)}
      </Text>
      <Flex gap="2" wrap="wrap">
        <Button
          type="button"
          variant="soft"
          disabled={disabled || !provider.source || !choice || added}
          onClick={() => onChange([...allowed, item])}
        >
          <PlusIcon aria-hidden />
          加入允許清單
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
          找不到供應商，請移除失效的模型。
        </Text>
      )}
      {connected && !catalog.length && (
        <Text as="p" size="2">
          請先在供應商設定中新增模型 ID 並儲存。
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
                  {!model && <small>找不到模型</small>}
                  {model &&
                    model.name !== modelId &&
                    (!short || catalog.some((m) => m.name === model.name && m.id !== modelId)) && (
                      <small>{modelId}</small>
                    )}
                </span>
                {selected && <Badge color="green">已選取</Badge>}
              </label>
            )
          })}
        </div>
      )}
      {provider && !provider.unavailable && catalog.length > 0 && (
        <details open={!short && !!connected}>
          <summary>搜尋模型（{catalog.length}）</summary>
          <Catalog provider={provider} allowed={allowed} disabled={disabled} onChange={onChange} />
        </details>
      )}
    </>
  )
}
