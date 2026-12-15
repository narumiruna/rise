import type { AgentPolicy, AgentProvider, AgentSettings } from "@narumitw/rise-contracts"
import { Badge, Button, Code, Flex, Heading, Text, TextArea, TextField } from "@radix-ui/themes"
import { useState } from "react"
import type { ProviderActions } from "./agent-settings"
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
  const [discovery, setDiscovery] = useState<{ provider: AgentProvider; ids: string[] }>()
  const [error, setError] = useState<{ field: string; message: string }>()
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
  function invalid(field: string, message: string) {
    setError({ field, message })
    document.getElementById(field)?.focus()
  }

  return (
    <div className="agent-group">
      <Flex gap="2" wrap="wrap" align="center">
        <Heading as="h4" size="3">
          自訂供應商設定
        </Heading>
        {draft && <Badge color="orange">尚未儲存</Badge>}
      </Flex>
      {!customOrigins.length ? (
        <Text as="p" size="2">
          尚無核准的來源。請由部署管理員在 Worker 變數 <Code>CUSTOM_PROVIDER_ORIGINS</Code>{" "}
          加入允許的 HTTPS 來源。
        </Text>
      ) : (
        <form
          className="custom-fields"
          aria-label="自訂供應商設定"
          method="post"
          onSubmit={async (event) => {
            event.preventDefault()
            if (busy || blocked) return
            if (!provider && settings.providers.some((p) => p.id === id))
              return invalid("custom-id", "此 ID 已在使用中，請改用其他 ID。")
            if (!approved(endpoint, customOrigins))
              return invalid(
                "custom-endpoint",
                "請使用核准的 HTTPS 來源與有效路徑，不含帳密、查詢參數或結尾斜線。",
              )
            if (
              modelIds.length > 100 ||
              modelIds.some((m) => !/^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/.test(m))
            )
              return invalid(
                "custom-models",
                "最多 100 個模型。ID 須以英數字開頭，限 160 字元，只能含英數字與 . _ : / @ + -。",
              )
            const saved = await onProvider(
              { action: "save", provider: { id, name: name.trim(), endpoint, modelIds } },
              changed ? "已儲存新端點，請重新設定 API 金鑰。" : `已儲存供應商 ${name}。`,
            )
            if (saved) onFinish(id)
          }}
        >
          <Text as="p" size="2" color="gray">
            支援 OpenAI 相容端點。請先儲存供應商，再設定 API 金鑰。
          </Text>
          <label htmlFor="custom-id">
            供應商 ID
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
            限 1–48 個小寫英文字母、數字或連字號，以字母開頭。儲存後無法修改。
          </Text>
          <label htmlFor="custom-name">
            顯示名稱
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
            端點（Base URL）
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
            核准的來源：{customOrigins.join("、")}。可加上 /v1 等路徑，結尾不加斜線。
          </Text>
          {changed && (
            <label className="endpoint-warning" key={endpoint}>
              <input name="confirm" type="checkbox" required disabled={busy} />
              我瞭解變更端點會撤銷原金鑰，必須重新授權，並會開始新對話。
              {settings.current.provider === id && "所有聊天室將暫停 AI 回覆。"}
            </label>
          )}
          <label htmlFor="custom-models">
            模型 ID（選填，每行一個）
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
            可手動輸入，或連線後向已儲存的端點探索。儲存後才會更新聊天模型，不會自動加入允許清單。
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
              探索模型
            </Button>
          )}
          {results.length > 0 && (
            <label htmlFor="discovered-model">
              探索結果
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
                  選擇模型以加入草稿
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
            {error?.message}
          </Text>
          {blocked && (
            <Text as="p" size="2" color="orange" highContrast>
              無法刪除允許清單中的模型。請先從清單移除並儲存模型設定。
            </Text>
          )}
          <Flex gap="2" wrap="wrap">
            <Button type="submit" disabled={busy || blocked || (!!provider && !draft)}>
              儲存供應商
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
                捨棄供應商變更
              </Button>
            )}
          </Flex>
        </form>
      )}
      {active && provider && (
        <>
          <ConfirmRemoval
            label="移除供應商"
            description={`將刪除 ${provider.name} 的端點、憑證與模型。此操作無法復原。`}
            disabled={busy || !!references.length}
            onConfirm={async () => {
              if (
                await onProvider(
                  { action: "remove", id: provider.id },
                  `已移除供應商 ${provider.name}。`,
                )
              )
                onFinish()
            }}
          />
          {!!references.length && (
            <Text as="p" size="2" color="gray">
              若要移除供應商，請先將它的模型從允許清單移除，並儲存模型設定。
            </Text>
          )}
        </>
      )}
    </div>
  )
}
