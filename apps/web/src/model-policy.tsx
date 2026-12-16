import type {
  AgentModel,
  AgentPolicy,
  AgentProvider,
  AgentSettings,
} from "@narumitw/rise-contracts"
import { CheckIcon, ChevronDownIcon, InfoCircledIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Flex, Text } from "@radix-ui/themes"
import { useState } from "react"
import { Message, type MessageId, useMessage } from "./i18n"
import { ProviderIcon } from "./provider-icon"
import "./model-policy.css"

export function sameModel(a: AgentModel, b: AgentModel) {
  return a.provider === b.provider && a.modelId === b.modelId
}

function key(item: AgentModel) {
  return JSON.stringify([item.provider, item.modelId])
}

function describe(providers: AgentProvider[], item: AgentModel, t: ReturnType<typeof useMessage>) {
  const provider = providers.find((p) => p.id === item.provider)
  const model = provider?.models.find((m) => m.id === item.modelId)
  const issue = !provider
    ? t("policy.providerNotFound")
    : (provider.unavailable ??
      (!model ? t("models.notFound") : !provider.source ? t("policy.disconnected") : undefined))
  return {
    provider: provider?.name ?? item.provider,
    name: model?.name ?? item.modelId,
    levels: model?.thinkingLevels ?? [],
    issue,
    unavailable: provider?.unavailable,
    valid: !!model && !provider?.unavailable,
  }
}

const levels = new Map<string, [MessageId, MessageId]>([
  ["off", ["policy.levelOff", "policy.hintOff"]],
  ["minimal", ["policy.levelMinimal", "policy.hintMinimal"]],
  ["low", ["policy.levelLow", "policy.hintLow"]],
  ["medium", ["policy.levelMedium", "policy.hintMedium"]],
  ["high", ["policy.levelHigh", "policy.hintHigh"]],
  ["xhigh", ["policy.levelExtraHigh", "policy.hintExtraHigh"]],
  ["max", ["policy.levelMax", "policy.hintMax"]],
])

export function levelName(level: string, t: ReturnType<typeof useMessage>) {
  const entry = levels.get(level)
  return entry ? t(entry[0]) : level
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
  const t = useMessage()
  const [confirm, setConfirm] = useState(false)
  const { current, allowed, thinkingLevel } = policy
  const saved = describe(settings.providers, settings.current, t)
  const options = allowed.map((item) => ({ item, ...describe(settings.providers, item, t) }))
  const selected = describe(settings.providers, current, t)
  const included = allowed.some((item) => sameModel(item, current))
  const levelCount = selected.levels.length
  const supported = selected.levels.includes(thinkingLevel)
  const fixed = supported && levelCount === 1
  const hint = levels.get(thinkingLevel)?.[1]
  const placeholder = levelCount ? t("policy.chooseLevel") : t("policy.noLevels")
  const invalid = options.some(
    ({ item, valid, issue }) =>
      !valid || (issue && !settings.allowed.some((m) => sameModel(m, item))),
  )
  const canSave = dirty && !busy && included && supported && !selected.issue && !invalid
  const switching = current.provider !== settings.current.provider
  const warning =
    selected.issue || !included
      ? t("policy.selectionUnavailable")
      : !supported
        ? t("policy.unsupportedLevel")
        : invalid
          ? t("policy.invalidModels", { section: t("providers.title") })
          : undefined

  return (
    <section className="model-panel" aria-label={t("policy.title")}>
      <header className="agent-summary">
        <div className="current-label" data-issue={!!saved.issue}>
          {saved.issue ? t("policy.currentSettings") : t("policy.inUse")}
        </div>
        <h2>{saved.name}</h2>
        <div className="current-meta">
          <span>{saved.provider}</span>
          <span>{t("policy.currentLevel", { level: levelName(settings.thinkingLevel, t) })}</span>
        </div>
        {saved.issue && (
          <Text as="p" color="orange" size="2" highContrast>
            <Message
              id="policy.reconnect"
              values={{
                issue: saved.unavailable ? (
                  <span lang="en">{saved.issue}</span>
                ) : (
                  t("policy.issueSentence", { issue: saved.issue })
                ),
              }}
            />
          </Text>
        )}
      </header>
      <form
        method="post"
        aria-label={t("policy.configureModel")}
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
              <label htmlFor="bot-model">{t("policy.botModel")}</label>
              {levelCount > 0 && (
                <span>
                  {levelCount === 1
                    ? t("policy.fixedLevel")
                    : t("policy.levelCount", { count: levelCount })}
                </span>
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
                    {t("policy.optionIssue", {
                      provider: selected.provider,
                      name: selected.name,
                      issue: t("policy.notListed"),
                    })}
                  </option>
                )}
                {options.map(({ item, provider, name, issue, unavailable }) => (
                  <option
                    key={key(item)}
                    value={key(item)}
                    disabled={!!issue}
                    lang={unavailable ? "en" : undefined}
                  >
                    {issue
                      ? t("policy.optionIssue", { provider, name, issue })
                      : `${provider} · ${name}`}
                  </option>
                ))}
              </select>
            </div>
            <p className="model-hint">{selected.provider}</p>
          </div>
          <div>
            <label htmlFor="thinking-level">{t("policy.thinkingLevel")}</label>
            <div className="model-picker">
              <strong aria-hidden="true">
                {supported ? levelName(thinkingLevel, t) : placeholder}
              </strong>
              {supported && levels.has(thinkingLevel) && (
                <code aria-hidden="true">{thinkingLevel}</code>
              )}
              {fixed ? (
                <small>{t("policy.fixed")}</small>
              ) : (
                levelCount > 0 && <ChevronDownIcon aria-hidden />
              )}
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
                    {levelName(level, t)}
                    {levels.has(level) && ` · ${level}`}
                  </option>
                ))}
              </select>
            </div>
            <p id="level-hint" className="model-hint" role="status">
              {fixed ? t("policy.fixedHint") : supported && hint && t(hint)}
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
            {switching ? t("policy.switchWarning") : t("policy.appliesNext")}
          </div>
          <Flex align="center" gap="3" wrap="wrap">
            {dirty && (
              <>
                <Badge color="orange">{t("common.unsaved")}</Badge>
                <Button
                  variant="ghost"
                  color="gray"
                  type="button"
                  disabled={busy}
                  onClick={() => onChange()}
                >
                  {t("policy.discardChanges")}
                </Button>
              </>
            )}
            <Button type="submit" disabled={!canSave}>
              <CheckIcon aria-hidden />
              {t("policy.save")}
            </Button>
          </Flex>
        </footer>
      </form>
      <AlertDialog.Root open={active && confirm} onOpenChange={setConfirm}>
        <AlertDialog.Content maxWidth="28rem" className="provider-confirm">
          <AlertDialog.Title>{t("policy.confirmSwitch")}</AlertDialog.Title>
          <AlertDialog.Description>
            {t("policy.switchDescription", { from: saved.provider, to: selected.provider })}
          </AlertDialog.Description>
          <Flex justify="end" gap="3" mt="4" wrap="wrap">
            <AlertDialog.Cancel>
              <Button color="gray" variant="soft">
                {t("common.cancel")}
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action>
              <Button disabled={!canSave} onClick={onSave}>
                {t("policy.switchAndSave")}
              </Button>
            </AlertDialog.Action>
          </Flex>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </section>
  )
}
