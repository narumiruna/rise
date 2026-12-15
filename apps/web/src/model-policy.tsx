import type {
  AgentModel,
  AgentPolicy,
  AgentProvider,
  AgentSettings,
} from "@narumitw/rise-contracts"
import { CheckIcon, ChevronDownIcon, InfoCircledIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Flex, Text } from "@radix-ui/themes"
import { useState } from "react"
import { ProviderIcon } from "./provider-icon"
import "./model-policy.css"

export function sameModel(a: AgentModel, b: AgentModel) {
  return a.provider === b.provider && a.modelId === b.modelId
}

function key(item: AgentModel) {
  return JSON.stringify([item.provider, item.modelId])
}

function describe(providers: AgentProvider[], item: AgentModel) {
  const provider = providers.find((p) => p.id === item.provider)
  const model = provider?.models.find((m) => m.id === item.modelId)
  const issue = !provider
    ? "找不到供應商"
    : (provider.unavailable ??
      (!model ? "找不到模型" : !provider.source ? "供應商未連線" : undefined))
  return {
    provider: provider?.name ?? item.provider,
    name: model?.name ?? item.modelId,
    levels: model?.thinkingLevels ?? [],
    issue,
    valid: !!model && !provider?.unavailable,
  }
}

const levels = new Map([
  ["off", ["關閉", "不使用額外推理。"]],
  ["minimal", ["極低", "優先縮短回覆時間。"]],
  ["low", ["低", "適合簡短問答，回覆較快。"]],
  ["medium", ["中", "兼顧回覆速度與推理深度。"]],
  ["high", ["高", "適合複雜問題，可能需要較長時間。"]],
  ["xhigh", ["極高", "加深推理，回覆時間可能更長。"]],
  ["max", ["最高", "使用模型支援的最高推理等級。"]],
])

export function levelName(level: string) {
  return levels.get(level)?.[0] ?? level
}

export function ModelPolicy({
  settings,
  policy,
  dirty,
  active,
  busy,
  onChange,
  onSave,
}: {
  settings: AgentSettings
  policy: AgentPolicy
  dirty: boolean
  active: boolean
  busy: boolean
  onChange(policy?: AgentPolicy): void
  onSave(): void
}) {
  const [confirm, setConfirm] = useState(false)
  const { current, allowed, thinkingLevel } = policy
  const saved = describe(settings.providers, settings.current)
  const options = allowed.map((item) => ({ item, ...describe(settings.providers, item) }))
  const selected = describe(settings.providers, current)
  const included = allowed.some((item) => sameModel(item, current))
  const levelCount = selected.levels.length
  const supported = selected.levels.includes(thinkingLevel)
  const fixed = supported && levelCount === 1
  const placeholder = levelCount ? "請選擇推理等級" : "無可用等級"
  const invalid = options.some(
    ({ item, valid, issue }) =>
      !valid || (issue && !settings.allowed.some((m) => sameModel(m, item))),
  )
  const canSave = dirty && !busy && included && supported && !selected.issue && !invalid
  const switching = current.provider !== settings.current.provider
  const warning =
    selected.issue || !included
      ? "目前選擇無法使用。請確認供應商連線，或加入可用的模型並改選。"
      : !supported
        ? "模型不支援此推理等級，請重新選擇。"
        : invalid
          ? "請到「供應商與可用模型」重新連線或移除無效項目。"
          : undefined

  return (
    <section className="model-panel" aria-label="Bot 模型設定">
      <header className="agent-summary">
        <div className="current-label" data-issue={!!saved.issue}>
          {saved.issue ? "目前設定" : "目前使用"}
        </div>
        <h2>{saved.name}</h2>
        <div className="current-meta">
          <span>{saved.provider}</span>
          <span>推理等級：{levelName(settings.thinkingLevel)}</span>
        </div>
        {saved.issue && (
          <Text as="p" color="orange" size="2" highContrast>
            {saved.issue}。請重新連線或改選模型。
          </Text>
        )}
      </header>
      <form
        method="post"
        aria-label="設定模型"
        onSubmit={(event) => {
          event.preventDefault()
          if (!canSave) return
          if (switching) setConfirm(true)
          else onSave()
        }}
      >
        <div className="policy-fields">
          <div>
            <div className="model-label">
              <label htmlFor="bot-model">Bot 模型</label>
              {levelCount > 0 && (
                <span>{levelCount === 1 ? "固定等級" : `可選 ${levelCount} 個等級`}</span>
              )}
            </div>
            <div className="model-picker">
              <ProviderIcon id={current.provider} />
              <strong aria-hidden="true">{selected.name}</strong>
              <ChevronDownIcon aria-hidden />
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
                    {selected.provider} · {selected.name}（不在清單中）
                  </option>
                )}
                {options.map(({ item, provider, name, issue }) => (
                  <option key={key(item)} value={key(item)} disabled={!!issue}>
                    {provider} · {name}
                    {issue && `（${issue}）`}
                  </option>
                ))}
              </select>
            </div>
            <p className="model-hint">{selected.provider}</p>
          </div>
          <div>
            <label htmlFor="thinking-level">推理等級</label>
            <div className="model-picker">
              <strong aria-hidden="true">
                {supported ? levelName(thinkingLevel) : placeholder}
              </strong>
              {supported && levels.has(thinkingLevel) && (
                <code aria-hidden="true">{thinkingLevel}</code>
              )}
              {fixed ? <small>固定</small> : levelCount > 0 && <ChevronDownIcon aria-hidden />}
              <select
                id="thinking-level"
                name="thinkingLevel"
                aria-describedby="level-hint"
                value={supported ? thinkingLevel : ""}
                disabled={busy || !!selected.issue || fixed || !levelCount}
                onChange={(event) => onChange({ ...policy, thinkingLevel: event.target.value })}
              >
                {!supported && (
                  <option value="" disabled>
                    {placeholder}
                  </option>
                )}
                {selected.levels.map((level) => (
                  <option key={level} value={level}>
                    {levelName(level)}
                    {levels.has(level) && ` · ${level}`}
                  </option>
                ))}
              </select>
            </div>
            <p id="level-hint" className="model-hint" role="status">
              {fixed ? "此模型不支援調整推理等級。" : supported && levels.get(thinkingLevel)?.[1]}
            </p>
          </div>
        </div>
        {warning && (
          <Text as="p" role="alert" size="2" color="orange" highContrast mt="3">
            {warning}
          </Text>
        )}
        <footer className="policy-footer">
          <div>
            <InfoCircledIcon aria-hidden />
            {switching
              ? "切換供應商會開始新對話，可能產生額外費用。"
              : "所有聊天室從下一則訊息開始套用。"}
          </div>
          <Flex align="center" gap="3" wrap="wrap">
            {dirty && (
              <>
                <Badge color="orange">尚未儲存</Badge>
                <Button
                  variant="ghost"
                  color="gray"
                  type="button"
                  disabled={busy}
                  onClick={() => onChange()}
                >
                  取消變更
                </Button>
              </>
            )}
            <Button type="submit" disabled={!canSave}>
              <CheckIcon aria-hidden />
              儲存設定
            </Button>
          </Flex>
        </footer>
      </form>
      <AlertDialog.Root open={active && confirm} onOpenChange={setConfirm}>
        <AlertDialog.Content maxWidth="28rem" className="provider-confirm">
          <AlertDialog.Title>確定切換供應商？</AlertDialog.Title>
          <AlertDialog.Description>
            將從 {saved.provider} 切換至 {selected.provider}
            。所有聊天室都會開始新對話，新供應商也可能收取額外費用。
          </AlertDialog.Description>
          <Flex justify="end" gap="3" mt="4" wrap="wrap">
            <AlertDialog.Cancel>
              <Button color="gray" variant="soft">
                取消
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action>
              <Button disabled={!canSave} onClick={onSave}>
                切換並儲存
              </Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </section>
  )
}
