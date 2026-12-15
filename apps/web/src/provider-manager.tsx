import type {
  AgentModel,
  AgentPolicy,
  AgentProvider,
  AgentSettings,
} from "@narumitw/rise-contracts"
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  Cross2Icon,
  MagnifyingGlassIcon,
  PlusIcon,
} from "@radix-ui/react-icons"
import { Badge, Button, Dialog, Flex, IconButton, Text, TextField } from "@radix-ui/themes"
import { type ReactNode, useState } from "react"
import type { ProviderActions } from "./agent-settings"
import { type CustomDraft, CustomEditor } from "./custom-provider"
import { Connection, ConnectionStatus, sources } from "./provider-connection"
import { ProviderIcon } from "./provider-icon"
import { ProviderModels } from "./provider-models"

function Directory({
  providers,
  busy,
  onSelect,
}: {
  providers: AgentProvider[]
  busy: boolean
  onSelect(id: string): void
}) {
  const [query, setQuery] = useState("")
  const visible = providers.filter((p) =>
    `${p.name} ${p.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  )
  return (
    <>
      <search aria-label="搜尋供應商">
        <Flex justify="between" align="center">
          <label htmlFor="provider-search">搜尋供應商</label>
          <Text size="2" color="gray" role="status">
            {visible.length} 項
          </Text>
        </Flex>
        <TextField.Root
          id="provider-search"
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
      <ul className="provider-results" aria-label="供應商清單">
        {visible.map((item) => (
          <li key={item.id}>
            <button type="button" disabled={busy} onClick={() => onSelect(item.id)}>
              <ProviderIcon id={item.id} />
              <span>{item.name}</span>
              <ConnectionStatus provider={item} />
            </button>
          </li>
        ))}
      </ul>
      {!visible.length && (
        <Text as="p" size="2">
          找不到供應商。請改用其他名稱或 ID。
        </Text>
      )}
      <Button type="button" variant="soft" disabled={busy} onClick={() => onSelect("")}>
        <PlusIcon aria-hidden /> 新增自訂供應商
      </Button>
    </>
  )
}

export function ProviderManager({
  settings,
  policy,
  drafts,
  notice,
  onEdit,
  onListChange,
  onDone,
  ...actions
}: ProviderActions & {
  settings: AgentSettings
  policy: AgentPolicy
  drafts: Map<string, CustomDraft>
  notice: ReactNode
  onEdit(id: string, value?: CustomDraft): void
  onListChange(items: AgentModel[]): void
  onDone(): void
}) {
  const { providers, login } = settings
  const [selected, setSelected] = useState<string | undefined>(
    login?.provider ?? policy.current.provider,
  )
  const [browsing, setBrowsing] = useState(false)
  const ids = new Set([
    ...(login ? [login.provider] : []),
    policy.current.provider,
    ...providers.filter((p) => p.source || p.endpoint || p.credentialUnreadable).map((p) => p.id),
    ...policy.allowed.map((m) => m.provider),
    ...drafts.keys(),
  ])
  if (selected !== undefined) ids.add(selected)

  function choose(id: string) {
    setSelected(id)
    setBrowsing(false)
    requestAnimationFrame(() => document.getElementById("expanded-provider")?.focus())
  }

  return (
    <>
      <Flex justify="between" align="center" gap="3">
        <Dialog.Title mb="0">{browsing ? "新增供應商" : "供應商與可用模型"}</Dialog.Title>
        <Dialog.Close>
          <IconButton type="button" aria-label="關閉" color="gray" variant="ghost" size="3">
            <Cross2Icon />
          </IconButton>
        </Dialog.Close>
      </Flex>
      <Dialog.Description color="gray" size="2" mt="2" mb="4">
        {browsing ? "選擇供應商後設定連線。" : "模型勾選後須回主頁儲存。連線變更立即生效。"}
      </Dialog.Description>
      {notice}
      {browsing ? (
        <Directory providers={providers} busy={actions.busy} onSelect={choose} />
      ) : (
        <>
          {Array.from(ids, (id) => {
            const provider = providers.find((p) => p.id === id)
            const draft = drafts.get(id)
            const expanded = selected === id
            const endpointChanged = !!(
              provider?.endpoint &&
              draft &&
              draft.endpoint !== provider.endpoint
            )
            const showConnection =
              !provider?.source || provider.unavailable || login?.provider === id || draft
            return (
              <div className="provider-card" key={id}>
                <button
                  type="button"
                  className="provider-heading"
                  aria-expanded={expanded}
                  id={expanded ? "expanded-provider" : undefined}
                  onClick={() => setSelected(expanded ? undefined : id)}
                >
                  <ProviderIcon id={id} />
                  <span>
                    <strong>{provider?.name ?? (id || "新增自訂供應商")}</strong>
                    <small>
                      {provider?.source === "binding"
                        ? "Workers AI binding"
                        : provider?.source
                          ? sources[provider.source]
                          : id}
                    </small>
                  </span>
                  {draft ? (
                    <Badge color="orange">草稿</Badge>
                  ) : (
                    provider && <ConnectionStatus provider={provider} />
                  )}
                  <ChevronDownIcon aria-hidden />
                </button>
                {expanded && (
                  <div className="provider-detail">
                    {id && (
                      <ProviderModels
                        id={id}
                        provider={provider}
                        policy={policy}
                        disabled={actions.busy || endpointChanged}
                        onChange={onListChange}
                      />
                    )}
                    {provider && (
                      <details className="connection-settings" open={!!showConnection}>
                        <summary>連線設定</summary>
                        <Text as="p" color="gray" size="2">
                          {provider.id}
                          {provider.endpoint && ` · ${provider.endpoint}`}
                        </Text>
                        <Connection
                          provider={provider}
                          settings={settings}
                          active
                          endpointChanged={endpointChanged}
                          {...actions}
                        />
                      </details>
                    )}
                    {(!id || provider?.endpoint) && (
                      <CustomEditor
                        active
                        provider={provider}
                        settings={settings}
                        policy={policy}
                        draft={draft}
                        onEdit={(value) => onEdit(id, value)}
                        onFinish={(next) => {
                          onEdit(id)
                          choose(next ?? policy.current.provider)
                        }}
                        {...actions}
                      />
                    )}
                  </div>
                )}
              </div>
            )
          })}
          <Button
            type="button"
            variant="ghost"
            disabled={actions.busy}
            onClick={() => {
              setBrowsing(true)
              requestAnimationFrame(() => document.getElementById("provider-search")?.focus())
            }}
          >
            <PlusIcon aria-hidden /> 新增供應商
          </Button>
        </>
      )}
      <Flex justify="end" align="center" gap="3" mt="4">
        {browsing ? (
          <Button type="button" variant="soft" color="gray" onClick={() => setBrowsing(false)}>
            <ArrowLeftIcon aria-hidden /> 返回清單
          </Button>
        ) : (
          <>
            <Dialog.Close>
              <Button type="button" color="gray" variant="outline">
                取消
              </Button>
            </Dialog.Close>
            <Button type="button" disabled={actions.busy} onClick={onDone}>
              完成
            </Button>
          </>
        )}
      </Flex>
    </>
  )
}
