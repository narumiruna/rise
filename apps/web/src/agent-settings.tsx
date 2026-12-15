import type { AgentModel, AgentSettings } from "@narumitw/rise-contracts"
import { Button, Flex, Heading, Text } from "@radix-ui/themes"
import { useState } from "react"
import { CodexLogin } from "./codex-login"
import "./agent-settings.css"

export function AgentSettingsForm({
  settings: { current, providers, codex },
  onCodex,
  busy,
  onSave,
}: {
  settings: AgentSettings
  busy: boolean
  onSave(model: AgentModel): Promise<boolean>
  onCodex(method: "POST" | "DELETE"): void
}) {
  const [draft, setDraft] = useState(current)
  const provider = providers.find((item) => item.id === draft.provider)
  const saved = providers.find((item) => item.id === current.provider)
  const savedModel = saved?.models.find((model) => model.id === current.modelId)
  const changed = draft.provider !== current.provider || draft.modelId !== current.modelId
  const canSave =
    changed &&
    provider &&
    !provider.missingSecret &&
    (provider.id !== "openai-codex" || codex.state === "connected") &&
    provider.models.some((model) => model.id === draft.modelId)

  return (
    <section className="agent-settings" aria-labelledby="agent-title">
      <Heading as="h2" size="4" id="agent-title" mb="2">
        Pi Agent
      </Heading>
      <Text as="p" size="2" color="gray" mb="3">
        目前設定：{saved?.name ?? current.provider} · {savedModel?.name ?? current.modelId}
        。儲存後，所有聊天室從下一則訊息開始使用新設定。
      </Text>
      <form
        method="post"
        onSubmit={(event) => {
          event.preventDefault()
          if (canSave && !busy) void onSave(draft)
        }}
      >
        <Flex align="end" gap="2" wrap="wrap">
          <label htmlFor="agent-provider">
            服務供應商（Provider）
            <select
              id="agent-provider"
              name="provider"
              disabled={busy}
              required
              value={draft.provider}
              aria-describedby="agent-note"
              onChange={(event) => {
                const provider = event.target.value
                setDraft(provider === current.provider ? current : { provider, modelId: "" })
              }}
            >
              {providers.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="agent-model">
            模型（Model）
            <select
              id="agent-model"
              name="modelId"
              disabled={busy}
              required
              value={draft.modelId}
              aria-describedby="agent-note"
              onChange={(event) => setDraft({ ...draft, modelId: event.target.value })}
            >
              <option value="" disabled>
                請選擇模型
              </option>
              {provider?.models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.name}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" disabled={busy || !canSave}>
            儲存設定
          </Button>
        </Flex>
        <Text
          as="p"
          id="agent-note"
          role="status"
          size="2"
          mt="2"
          highContrast={Boolean(provider?.missingSecret)}
          color={provider?.missingSecret ? "orange" : "gray"}
        >
          {provider?.missingSecret
            ? `請先將 ${provider.missingSecret} 設為 Cloudflare Worker 的 Secret，再重新登入。`
            : draft.provider !== current.provider
              ? "切換供應商會開始新對話，不會傳送先前的對話內容。新供應商可能另行收費。"
              : "同一供應商內切換模型會保留對話內容。"}
        </Text>
      </form>
      {draft.provider === "openai-codex" && (
        <CodexLogin
          status={codex}
          active={current.provider === "openai-codex"}
          busy={busy}
          onChange={onCodex}
        />
      )}
    </section>
  )
}
