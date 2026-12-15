import type {
  AgentPolicy,
  AgentProvider,
  AgentSettings,
  ProviderAction,
} from "@narumitw/rise-contracts"
import { ArrowRightIcon, MagnifyingGlassIcon, PlusIcon } from "@radix-ui/react-icons"
import { Badge, Button, Flex, Heading, Text, TextField } from "@radix-ui/themes"
import { useEffect, useState } from "react"
import { type CustomDraft, CustomEditor } from "./custom-provider"
import { Catalog, describe, ModelPolicy, sameModel } from "./model-policy"
import { Connection, ConnectionStatus } from "./provider-connection"
import "./agent-settings.css"

export type ProviderActions = {
  busy: boolean
  onProvider(action: ProviderAction, message?: string): Promise<boolean>
  onCheck(provider: AgentProvider): void
  onDiscover(provider: AgentProvider, receive: (modelIds: string[]) => void): void
}

function goTo(id: string) {
  requestAnimationFrame(() => {
    const target = document.getElementById(id)
    target?.focus()
    target?.scrollIntoView({ block: "start" })
  })
}

export function AgentSettingsForm({
  settings,
  active,
  onSave,
  ...actions
}: ProviderActions & {
  settings: AgentSettings
  active: boolean
  onSave(policy: AgentPolicy): Promise<boolean>
}) {
  const { providers, current, allowed, thinkingLevel, login } = settings
  const [selected, setSelected] = useState(login?.provider ?? current.provider)
  const [query, setQuery] = useState("")
  const [drafts, setDrafts] = useState(new Map<string, CustomDraft>())
  const [draft, setDraft] = useState<AgentPolicy>()
  const policy = draft ?? { allowed, current, thinkingLevel }
  const dirty =
    !sameModel(policy.current, current) ||
    policy.thinkingLevel !== thinkingLevel ||
    policy.allowed.length !== allowed.length ||
    policy.allowed.some((item, i) => !sameModel(item, allowed[i]))
  const pending = dirty || drafts.size > 0
  useEffect(() => {
    if (!pending) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [pending])

  const saved = describe(providers, current)
  const provider = providers.find((p) => p.id === selected)
  const visible = providers.filter((p) =>
    `${p.name} ${p.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  )
  const custom = drafts.get(selected)
  const endpointChanged = provider?.endpoint && custom && custom.endpoint !== provider.endpoint
  const choose = (id: string) => {
    setSelected(id)
    goTo("provider-heading")
  }
  function edit(value?: CustomDraft) {
    setDrafts((previous) => {
      const next = new Map(previous)
      if (value) next.set(selected, value)
      else next.delete(selected)
      return next
    })
  }

  return (
    <div className="agent-settings">
      <div className="agent-summary">
        <div>
          <Text as="p" size="2" weight="medium">
            目前的 Bot 模型
          </Text>
          <Text as="p" weight="bold">
            {saved.label} · {thinkingLevel}
          </Text>
          {!saved.issue && !saved.levels.includes(thinkingLevel) && (
            <Text as="p" size="2" color="orange" highContrast>
              此模型已不支援目前的推理等級。請編輯模型設定。
            </Text>
          )}
          {saved.issue && (
            <Text as="p" size="2" color="orange" highContrast>
              {saved.issue}。請重新連線或改選模型。
            </Text>
          )}
        </div>
        <Button type="button" variant="outline" onClick={() => goTo("model-policy")}>
          {dirty ? "檢視未儲存的模型設定" : "編輯模型設定"} <ArrowRightIcon aria-hidden />
        </Button>
      </div>
      <section className="agent-panel" aria-labelledby="directory-title">
        <Flex align="center" justify="between" gap="2" wrap="wrap">
          <Heading as="h2" size="4" id="directory-title">
            供應商連線
          </Heading>
          <Button type="button" variant="soft" disabled={actions.busy} onClick={() => choose("")}>
            <PlusIcon aria-hidden />
            新增自訂供應商{drafts.has("") && "（草稿）"}
          </Button>
        </Flex>
        <Text as="p" size="2" color="gray" mt="2">
          連線後才能將模型加入允許清單。連線或加入清單都不會切換 Bot 模型。
        </Text>
        {login && login.state !== "failed" && selected !== login.provider && (
          <Button
            type="button"
            variant="soft"
            mt="3"
            disabled={actions.busy}
            onClick={() => choose(login.provider)}
          >
            返回 {login.provider} 完成授權
          </Button>
        )}
        <div className="provider-browser">
          <div>
            <search aria-label="搜尋供應商">
              <Flex justify="between" gap="2" align="center">
                <label htmlFor="provider-search">搜尋供應商</label>
                <Text size="2" color="gray" role="status">
                  {visible.length} 項
                </Text>
              </Flex>
              <TextField.Root
                id="provider-search"
                name="provider-search"
                type="search"
                value={query}
                placeholder="名稱或 ID"
                onChange={(event) => setQuery(event.target.value)}
              >
                <TextField.Slot>
                  <MagnifyingGlassIcon aria-hidden />
                </TextField.Slot>
              </TextField.Root>
            </search>
            <a className="skip-directory" href="#provider-heading">
              跳至供應商詳細資料
            </a>
            <ul className="provider-results" aria-label="供應商清單">
              {visible.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    disabled={actions.busy}
                    aria-current={item.id === selected ? "true" : undefined}
                    onClick={() => choose(item.id)}
                  >
                    <span>
                      {item.name}
                      {drafts.has(item.id) && <Badge color="orange">草稿</Badge>}
                    </span>
                    <ConnectionStatus provider={item} />
                  </button>
                </li>
              ))}
            </ul>
            {!visible.length && (
              <Text as="p" size="2" mt="2">
                找不到供應商。請改用其他名稱或 ID。
              </Text>
            )}
          </div>
          <div className="provider-detail" key={selected}>
            <Flex align="center" wrap="wrap" gap="2">
              <Heading as="h3" size="4" tabIndex={-1} id="provider-heading">
                {provider?.name ?? (selected || "新增自訂供應商")}
              </Heading>
              {provider && <ConnectionStatus provider={provider} />}
              {provider?.endpoint && <Badge color="blue">自訂</Badge>}
            </Flex>
            {provider && (
              <Text as="p" color="gray" size="2">
                {provider.id}
                {provider.endpoint && ` · ${provider.endpoint}`}
              </Text>
            )}
            {selected && !provider && (
              <Text as="p" color="orange" highContrast>
                目錄中已無此供應商。請選擇其他供應商，並移除失效的模型。
              </Text>
            )}
            {provider && (
              <Connection
                provider={provider}
                settings={settings}
                active={active}
                endpointChanged={!!endpointChanged}
                {...actions}
              />
            )}
            {(!selected || provider?.endpoint) && (
              <CustomEditor
                active={active}
                provider={provider}
                settings={settings}
                policy={policy}
                draft={custom}
                onEdit={edit}
                onFinish={(id) => {
                  edit()
                  setQuery("")
                  choose(id ?? providers.find((item) => item.id !== selected)?.id ?? "")
                }}
                {...actions}
              />
            )}
            {provider && !provider.unavailable && (
              <Catalog
                provider={provider}
                policy={policy}
                disabled={actions.busy || !!endpointChanged}
                onChange={setDraft}
                onReview={() => goTo("model-policy")}
              />
            )}
          </div>
        </div>
      </section>
      <ModelPolicy
        settings={settings}
        policy={policy}
        dirty={dirty}
        busy={actions.busy}
        onChange={setDraft}
        onSave={async () => {
          if (await onSave(policy)) setDraft(undefined)
        }}
      />
    </div>
  )
}
