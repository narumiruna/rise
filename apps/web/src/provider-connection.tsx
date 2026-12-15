import type { AgentProvider, AgentSettings, ProviderLogin } from "@narumitw/rise-contracts"
import { ExternalLinkIcon } from "@radix-ui/react-icons"
import { AlertDialog, Badge, Button, Code, Flex, Heading, Text, TextField } from "@radix-ui/themes"
import type { ProviderActions } from "./agent-settings"

export function ConnectionStatus({ provider }: { provider: AgentProvider }) {
  if (provider.unavailable) return <Badge color="orange">不支援</Badge>
  if (provider.credentialUnreadable) return <Badge color="orange">憑證無法讀取</Badge>
  return provider.source ? <Badge color="green">已設定</Badge> : <Badge color="gray">未設定</Badge>
}

export function ConfirmRemoval({
  label,
  description,
  disabled,
  onConfirm,
}: {
  label: string
  description: string
  disabled: boolean
  onConfirm(): void
}) {
  return (
    <AlertDialog.Root>
      <AlertDialog.Trigger>
        <Button type="button" color="red" variant="outline" disabled={disabled}>
          {label}
        </Button>
      </AlertDialog.Trigger>
      <AlertDialog.Content maxWidth="28rem" className="provider-confirm">
        <AlertDialog.Title>{label}？</AlertDialog.Title>
        <AlertDialog.Description>{description}</AlertDialog.Description>
        <Flex gap="3" justify="end" mt="4" wrap="wrap">
          <AlertDialog.Cancel>
            <Button variant="soft" color="gray">
              取消
            </Button>
          </AlertDialog.Cancel>
          <AlertDialog.Action>
            <Button color="red" onClick={onConfirm}>
              確認{label}
            </Button>
          </AlertDialog.Action>
        </Flex>
      </AlertDialog.Content>
    </AlertDialog.Root>
  )
}

function DeviceLogin({
  login,
  busy,
  onProvider,
}: Pick<ProviderActions, "busy" | "onProvider"> & { login: ProviderLogin }) {
  const url = login.url && /^https:\/\//i.test(login.url) ? login.url : undefined
  return (
    <div className="device-login">
      <div role="status">
        {login.state === "starting" ? (
          "正在取得裝置碼…"
        ) : login.code && url && login.expiresAt > Date.now() ? (
          <>
            <Text as="p" size="2">
              在供應商網站輸入裝置碼，請勿與他人分享。
            </Text>
            <Code className="device-code" size="5">
              {login.code}
            </Code>
            <Text as="p" size="2">
              請在 {new Date(login.expiresAt).toLocaleTimeString("zh-TW")}{" "}
              前完成授權。此頁會自動更新。
            </Text>
            <Button asChild mt="3">
              <a href={url} target="_blank" rel="noopener noreferrer">
                前往授權（新分頁）
                <ExternalLinkIcon aria-hidden />
              </a>
            </Button>
          </>
        ) : (
          "裝置碼無法使用或已過期。請取消授權後重試。"
        )}
      </div>
      <Button
        type="button"
        variant="soft"
        mt="3"
        disabled={busy}
        onClick={() =>
          onProvider(
            { action: "cancel", id: login.provider, operationId: login.id },
            "已取消授權。",
          )
        }
      >
        取消授權
      </Button>
    </div>
  )
}

export const sources = {
  binding: "Workers AI binding（不需要金鑰）",
  secret: "Worker Secret",
  apiKey: "管理頁儲存的 API 金鑰",
  oauth: "OAuth 裝置碼登入",
}

export function Connection({
  provider,
  settings,
  active,
  busy,
  endpointChanged,
  onProvider,
  onCheck,
}: ProviderActions & {
  provider: AgentProvider
  settings: AgentSettings
  active: boolean
  endpointChanged: boolean
}) {
  const {
    id,
    name,
    source,
    unavailable,
    apiKey,
    oauth,
    secretAvailable,
    missingSecret,
    credentialUnreadable,
  } = provider
  const { encryptionAvailable, login } = settings
  const pending = login && login.state !== "failed" ? login : null
  const current = settings.current.provider === id
  const locked = busy || endpointChanged
  return (
    <div className="agent-group">
      <Heading as="h4" size="3">
        連線方式
      </Heading>
      {unavailable && (
        <Text as="p" color="orange" highContrast size="2">
          {unavailable}
        </Text>
      )}
      {credentialUnreadable && (
        <Text as="p" color="orange" highContrast size="2">
          無法讀取已儲存的憑證。請先將 <Code>ENCRYPTION_KEY</Code> 還原為原值，再檢查本機設定。
          若無法還原，請中斷連線後重新設定憑證。
        </Text>
      )}
      {source && (
        <Text as="p" size="2">
          目前使用：{sources[source]}
        </Text>
      )}
      {!unavailable && (
        <Text as="p" size="2" color="gray">
          只檢查本機設定，不會向供應商驗證帳號權限、額度或模型存取權。
        </Text>
      )}
      <Flex gap="2" wrap="wrap">
        {!unavailable && (
          <Button
            type="button"
            variant="outline"
            disabled={locked}
            onClick={() => onCheck(provider)}
          >
            檢查本機設定
          </Button>
        )}
        {active && source !== "binding" && (source || credentialUnreadable) && (
          <ConfirmRemoval
            label="中斷連線"
            disabled={locked}
            description={`將停止使用 ${name}，並移除管理頁儲存的憑證。${credentialUnreadable ? "移除後無法復原。" : ""}不會自動改用其他來源。${current ? "所有聊天室將暫停 AI 回覆，直到重新連線或改選其他模型。" : ""}`}
            onConfirm={() => onProvider({ action: "disconnect", id }, `${name} 已中斷連線。`)}
          />
        )}
      </Flex>
      {endpointChanged && (
        <Text as="p" color="orange" highContrast size="2">
          端點已變更。請先儲存或捨棄變更，再管理連線。
        </Text>
      )}
      {!unavailable && !credentialUnreadable && source !== "binding" && (
        <>
          {!encryptionAvailable && (apiKey || oauth) && (
            <Text as="p" size="2">
              請先在 Worker 設定 <Code>ENCRYPTION_KEY</Code>，才能儲存金鑰或登入帳號。
            </Text>
          )}
          {missingSecret && !secretAvailable && (
            <Text as="p" size="2" color="gray">
              也可在 Worker 設定 <Code>{missingSecret}</Code>，再重新登入管理頁。
            </Text>
          )}
          {source && (apiKey || secretAvailable) && (
            <Text as="p" size="2" color="gray">
              儲存新金鑰或改用其他來源會立即取代目前的連線。{current && "這會影響所有聊天室。"}
            </Text>
          )}
          {secretAvailable && source !== "secret" && (
            <Button
              type="button"
              variant="soft"
              disabled={locked || pending?.provider === id}
              onClick={() =>
                onProvider({ action: "useSecret", id }, `${name} 已改用 Worker Secret。`)
              }
            >
              使用 Worker Secret
            </Button>
          )}
          {login?.provider === id && login.state === "failed" && (
            <Text as="p" size="2" color="red" role="alert">
              授權失敗或已逾時，請重新登入供應商。
            </Text>
          )}
          {pending?.provider === id ? (
            active && <DeviceLogin login={pending} busy={busy} onProvider={onProvider} />
          ) : (
            <>
              {oauth &&
                encryptionAvailable &&
                (!source ? (
                  <Button
                    type="button"
                    variant="soft"
                    disabled={locked || !!pending}
                    onClick={() => onProvider({ action: "login", id })}
                  >
                    使用裝置碼登入（OAuth）
                  </Button>
                ) : (
                  <Text as="p" size="2" color="gray">
                    如要使用裝置碼重新登入，請先中斷連線。
                  </Text>
                ))}
              {active && apiKey && encryptionAvailable && !endpointChanged && (
                <form
                  method="post"
                  autoComplete="off"
                  aria-label="設定 API 金鑰"
                  key={`${source}:${provider.endpoint}`}
                  onSubmit={(event) => {
                    event.preventDefault()
                    const form = event.currentTarget
                    const key = String(new FormData(form).get("key")).trim()
                    form.reset()
                    if (key && !locked)
                      void onProvider(
                        { action: "setKey", id, key, endpoint: provider.endpoint },
                        `${name} 已儲存新的 API 金鑰。`,
                      )
                  }}
                >
                  <Flex gap="2" wrap="wrap" align="end">
                    <label htmlFor="provider-key">
                      {source ? "新的 API 金鑰" : "API 金鑰"}
                      <TextField.Root
                        type="password"
                        id="provider-key"
                        name="key"
                        required
                        pattern=".*\S.*"
                        maxLength={8192}
                        autoComplete="off"
                        spellCheck={false}
                        readOnly={busy}
                        aria-describedby="key-note"
                      />
                    </label>
                    <Button type="submit" disabled={busy}>
                      {source ? "以新金鑰取代" : "儲存金鑰"}
                    </Button>
                  </Flex>
                  <Text as="p" size="2" mt="2" color="gray" id="key-note">
                    金鑰只供寫入，送出或切換頁面即清空，不會顯示已儲存的值。
                  </Text>
                </form>
              )}
            </>
          )}
          {!apiKey && !oauth && !secretAvailable && !missingSecret && !source && (
            <Text as="p" size="2">
              目前沒有可用的連線方式。
            </Text>
          )}
        </>
      )}
    </div>
  )
}
