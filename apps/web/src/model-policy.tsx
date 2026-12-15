import { Combobox } from "@base-ui/react/combobox"
import type {
  AgentModel,
  AgentPolicy,
  AgentProvider,
  AgentSettings,
} from "@narumitw/rise-contracts"
import {
  CheckIcon,
  ChevronDownIcon,
  Cross2Icon,
  MagnifyingGlassIcon,
  PlusIcon,
} from "@radix-ui/react-icons"
import { Badge, Button, Flex, Heading, Text } from "@radix-ui/themes"
import { useState } from "react"

export function sameModel(a: AgentModel, b: AgentModel) {
  return a.provider === b.provider && a.modelId === b.modelId
}

function key(item: AgentModel) {
  return JSON.stringify([item.provider, item.modelId])
}

export function describe(providers: AgentProvider[], item: AgentModel) {
  const provider = providers.find((p) => p.id === item.provider)
  const model = provider?.models.find((m) => m.id === item.modelId)
  const issue = !provider
    ? "找不到供應商"
    : (provider.unavailable ??
      (!model ? "找不到模型" : !provider.source ? "供應商未連線" : undefined))
  return {
    label: `${provider?.name ?? item.provider} · ${model?.name ?? item.modelId}`,
    levels: model?.thinkingLevels ?? [],
    issue,
    valid: !!model && !provider?.unavailable,
  }
}

export function Catalog({
  provider,
  policy,
  disabled,
  onChange,
  onReview,
}: {
  provider: AgentProvider
  policy: AgentPolicy
  disabled: boolean
  onChange(policy: AgentPolicy): void
  onReview(): void
}) {
  const [modelId, setModelId] = useState("")
  const [filtering, setFiltering] = useState(false)
  const selected = provider.models.find((model) => model.id === modelId)
  const choice = !filtering && selected
  const item = { provider: provider.id, modelId }
  const added = policy.allowed.some((m) => sameModel(m, item))
  return (
    <div className="agent-group">
      <Heading as="h4" size="3">
        聊天模型（{provider.models.length}）
      </Heading>
      {provider.models.length === 0 ? (
        <Text as="p" size="2">
          尚無模型。請先在供應商設定中新增模型 ID 並儲存。
        </Text>
      ) : (
        <>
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
            <Combobox.Portal>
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
                  : `支援的推理等級：${choice.thinkingLevels.join("、")}`)}
          </Text>
          <Flex gap="2" wrap="wrap">
            <Button
              type="button"
              variant="soft"
              disabled={disabled || !provider.source || !choice || added}
              onClick={() => onChange({ ...policy, allowed: [...policy.allowed, item] })}
            >
              <PlusIcon aria-hidden />
              加入允許清單
            </Button>
            {added && choice && (
              <Button type="button" variant="outline" onClick={onReview}>
                檢視模型設定
              </Button>
            )}
          </Flex>
        </>
      )}
    </div>
  )
}

export function ModelPolicy({
  settings,
  policy,
  dirty,
  busy,
  onChange,
  onSave,
}: {
  settings: AgentSettings
  policy: AgentPolicy
  dirty: boolean
  busy: boolean
  onChange(policy?: AgentPolicy): void
  onSave(): void
}) {
  const { current, allowed, thinkingLevel } = policy
  const options = allowed.map((item) => ({ item, ...describe(settings.providers, item) }))
  const selected = describe(settings.providers, current)
  const included = allowed.some((item) => sameModel(item, current))
  const supported = selected.levels.includes(thinkingLevel)
  const invalid = options.some(
    ({ item, valid, issue }) =>
      !valid || (issue && !settings.allowed.some((m) => sameModel(m, item))),
  )
  const canSave = dirty && !busy && included && supported && !selected.issue && !invalid

  return (
    <section className="agent-panel" aria-labelledby="model-policy">
      <Flex gap="2" align="center" wrap="wrap">
        <Heading as="h2" size="4" id="model-policy" tabIndex={-1}>
          全域模型設定
        </Heading>
        <span role="status">{dirty && <Badge color="orange">尚未儲存</Badge>}</span>
      </Flex>
      <Text as="p" size="2" color="gray" mt="2">
        儲存後，所有聊天室從下一則訊息開始使用新設定。切換供應商或端點會開始新對話，並可能產生額外費用。
      </Text>
      <div className="agent-group">
        <Heading as="h3" size="3">
          允許清單（{allowed.length}）
        </Heading>
        <Text as="p" size="2" color="gray">
          從供應商加入模型。如要移除已選取的模型，請先改選其他 Bot 模型。
        </Text>
        <ul className="allowed-list">
          {options.map(({ item, label, issue }) => (
            <li key={key(item)}>
              <div>
                <Text weight="medium">{label}</Text>
                <Text as="p" size="2" color="gray">
                  {item.provider} / {item.modelId}
                </Text>
                {issue && (
                  <Text as="p" size="2" color="orange" highContrast>
                    {issue}
                  </Text>
                )}
              </div>
              {sameModel(item, current) ? (
                <Badge>已選取</Badge>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  color="red"
                  aria-label={`從允許清單移除 ${label}`}
                  disabled={busy}
                  onClick={() =>
                    onChange({ ...policy, allowed: allowed.filter((m) => !sameModel(m, item)) })
                  }
                >
                  移除
                </Button>
              )}
            </li>
          ))}
        </ul>
        {invalid && (
          <Text as="p" size="2" color="orange" highContrast>
            請重新連線或移除無效項目，再儲存設定。
          </Text>
        )}
      </div>
      <form
        className="agent-group"
        method="post"
        aria-labelledby="model-policy"
        onSubmit={(event) => {
          event.preventDefault()
          if (canSave) onSave()
        }}
      >
        <div className="policy-fields">
          <label htmlFor="bot-model">
            Bot 模型
            <select
              name="bot-model"
              id="bot-model"
              value={key(current)}
              disabled={busy}
              onChange={(event) => {
                const option = options.find(({ item }) => key(item) === event.target.value)
                if (!option || option.issue) return
                const { item, levels } = option
                const level =
                  sameModel(item, settings.current) && levels.includes(settings.thinkingLevel)
                    ? settings.thinkingLevel
                    : levels.includes("off")
                      ? "off"
                      : levels[0]
                onChange({ ...policy, current: item, thinkingLevel: level })
              }}
            >
              {!included && (
                <option value={key(current)} disabled>
                  {selected.label}（不在清單中）
                </option>
              )}
              {options.map(({ item, label, issue }) => (
                <option key={key(item)} value={key(item)} disabled={!!issue}>
                  {label}
                  {issue && `（${issue}）`}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="thinking-level">
            推理等級（Thinking Level）
            <select
              name="thinkingLevel"
              id="thinking-level"
              value={thinkingLevel}
              disabled={busy || !!selected.issue || (supported && selected.levels.length === 1)}
              onChange={(event) => onChange({ ...policy, thinkingLevel: event.target.value })}
            >
              {!supported && (
                <option value={thinkingLevel} disabled>
                  {thinkingLevel}（不支援）
                </option>
              )}
              {selected.levels.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
          </label>
        </div>
        <Text
          as="p"
          size="2"
          role="status"
          color={selected.issue || !supported || !included ? "orange" : "gray"}
          highContrast
        >
          {selected.issue || !included
            ? "目前選擇無法使用。請確認連線，或加入可用的模型並改選。"
            : !supported
              ? "模型不支援此推理等級，請重新選擇。"
              : `選擇的模型將使用 ${thinkingLevel}。只列出此模型支援的推理等級。`}
        </Text>
        <Flex gap="2" align="center" wrap="wrap">
          <Button type="submit" disabled={!canSave}>
            儲存模型設定
          </Button>
          {dirty && (
            <Button
              variant="soft"
              color="gray"
              type="button"
              disabled={busy}
              onClick={() => onChange()}
            >
              捨棄模型變更
            </Button>
          )}
        </Flex>
      </form>
    </section>
  )
}
