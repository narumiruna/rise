import type { AdminStatus } from "@narumitw/rise-contracts"
import { LockClosedIcon, PlusIcon } from "@radix-ui/react-icons"
import { Button, Flex, Heading, Switch, Text, TextField } from "@radix-ui/themes"
import { useEffect, useRef, useState } from "react"
import { type Access, auth, canRegister, canVerify, passkey, recovery } from "./auth"
import { PasskeyIcon, ShieldIcon } from "./security-icons"
import { TokenField, takeToken } from "./token-field"
import "./security-settings.css"

type Props = {
  access: Access
  busy: boolean
  onUpdate(action: () => Promise<AdminStatus>, message: string): Promise<boolean>
}

type Confirmation =
  | { action: "enable" | "disable" | "reauth" }
  | { action: "remove"; id: string; name: string }

const dates = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "short" })

function DateTime({ value }: { value: number }) {
  return <time dateTime={new Date(value).toISOString()}>{dates.format(value)}</time>
}

function VerifyDialog({
  access,
  busy,
  onUpdate,
  confirmation,
  onClose,
}: Props & {
  confirmation: Confirmation
  onClose(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const {
    tokenEnabled,
    session: { passkeys },
  } = access
  const { action } = confirmation
  const canChoose = tokenEnabled && (action === "remove" || action === "reauth")
  const hasPasskey = canVerify && passkeys.length > 0
  const [preferToken, setPreferToken] = useState(false)
  const useToken = canChoose && (preferToken || !hasPasskey)

  useEffect(() => {
    dialog.current?.showModal()
  }, [])

  const title = {
    disable: "停用管理金鑰？",
    enable: "重新啟用管理金鑰？",
    reauth: "再次驗證身分",
    remove: confirmation.action === "remove" ? `移除「${confirmation.name}」？` : "",
  }[action]
  const description = {
    disable:
      "使用 ADMIN_TOKEN 的自動化將中斷，以管理金鑰登入的工作階段也會失效。建議保留兩組通行金鑰。若遺失所有通行金鑰，需要 Cloudflare 部署權限才能復原。",
    enable:
      "驗證後，現有的 ADMIN_TOKEN 將可再次用於登入與管理 API。若懷疑金鑰已外洩，請改由部署者更換金鑰。",
    reauth: "建立通行金鑰前，請先再次驗證身分。",
    remove:
      "這組通行金鑰將無法再登入 Rise，已用它登入的裝置也會登出。移除只會撤銷 Rise 的授權，密碼管理器中可能仍有副本。",
  }[action]
  const label = {
    disable: "驗證並停用",
    enable: "驗證並啟用",
    reauth: "驗證身分",
    remove: "驗證並移除",
  }[action]
  const success = {
    disable: "已停用管理金鑰，現在僅限通行金鑰登入。",
    enable: "已重新啟用管理金鑰。",
    reauth: `已驗證身分，請再次按下「${passkeys.length ? "新增" : "建立"}通行金鑰」。`,
    remove:
      passkeys.length === 1
        ? "已移除最後一組通行金鑰。下次請使用管理金鑰登入。"
        : "已移除通行金鑰。",
  }[action]

  return (
    <dialog
      className="security-dialog"
      ref={dialog}
      aria-labelledby="verify-title"
      aria-describedby="verify-hint"
      onClose={onClose}
      onCancel={(event) => {
        if (busy) event.preventDefault()
      }}
    >
      <Heading as="h1" size="5" id="verify-title">
        {title}
      </Heading>
      <p id="verify-hint">
        {description}
        {action === "remove" && passkeys.length === 1 && (
          <strong>這是最後一組，請先確認已保存管理金鑰。</strong>
        )}
      </p>
      <form
        method="post"
        aria-busy={busy}
        onSubmit={async (event) => {
          event.preventDefault()
          if (busy) return
          const token = useToken ? takeToken(event.currentTarget) : undefined
          const updated = await onUpdate(() => {
            if (confirmation.action === "remove") {
              const { id } = confirmation
              return token === undefined
                ? passkey({ action: "remove", id })
                : auth("remove", { id, token })
            }
            return token === undefined
              ? passkey({ action: confirmation.action })
              : auth("token", { token })
          }, success)
          requestAnimationFrame(() => {
            if (!dialog.current) return
            dialog.current.close()
            if (action === "remove" && updated) document.getElementById("page-heading")?.focus()
          })
        }}
      >
        {useToken && <TokenField busy={busy} hint="verify-hint" />}
        <Flex align="center" justify="end" gap="3" wrap="wrap" mt="4">
          <Button
            type="button"
            variant="outline"
            color="gray"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            取消
          </Button>
          <Button
            type="submit"
            color={action === "disable" || action === "remove" ? "red" : "teal"}
            disabled={busy}
          >
            {!useToken && <PasskeyIcon />}
            {busy ? "驗證中…" : label}
          </Button>
        </Flex>
        {canChoose && hasPasskey && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setPreferToken(!useToken)
              if (!useToken)
                requestAnimationFrame(() => dialog.current?.querySelector("input")?.focus())
            }}
          >
            {useToken ? "改用通行金鑰" : "改用管理金鑰"}
          </Button>
        )}
      </form>
    </dialog>
  )
}

export function SecuritySettings({ access, busy, onUpdate }: Props) {
  const {
    tokenEnabled,
    session: { passkeys },
  } = access
  const [confirmation, setConfirmation] = useState<Confirmation>()
  const lastRequired = !tokenEnabled && passkeys.length === 1
  const labeledKeys = passkeys.map((key, index) =>
    passkeys.some((other) => other.id !== key.id && other.name === key.name)
      ? { ...key, name: `${key.name}（第 ${index + 1} 組）` }
      : key,
  )

  return (
    <div className="security-settings">
      <section>
        <div className="security-row">
          <div>
            <Heading as="h2" size="4">
              <PasskeyIcon />
              通行金鑰
            </Heading>
            <Text as="p" size="2">
              用指紋、臉部辨識或 PIN 碼登入 Rise。
            </Text>
          </div>
          {canRegister && (
            <form
              className="passkey-form"
              method="post"
              onSubmit={async (event) => {
                event.preventDefault()
                if (busy) return
                const form = event.currentTarget
                const name = String(new FormData(form).get("name")).trim()
                const created = await onUpdate(async () => {
                  try {
                    return await passkey({ action: "register" }, name || undefined)
                  } catch (err) {
                    if (err instanceof Response && err.status === 403)
                      setConfirmation({ action: "reauth" })
                    throw err
                  }
                }, "已建立通行金鑰。下次可以用它登入。")
                if (created) form.reset()
              }}
            >
              <div>
                <label htmlFor="passkey-name">通行金鑰名稱（選填）</label>
                <TextField.Root
                  id="passkey-name"
                  name="name"
                  readOnly={busy}
                  maxLength={32}
                  autoComplete="off"
                  placeholder="例如：個人筆電"
                />
              </div>
              <Button type="submit" disabled={busy}>
                <PlusIcon aria-hidden />
                {passkeys.length ? "新增通行金鑰" : "建立通行金鑰"}
              </Button>
            </form>
          )}
        </div>
        {!canRegister && (
          <Text as="p" size="2">
            此瀏覽器無法建立通行金鑰。請更新瀏覽器或改用其他裝置。
          </Text>
        )}
        {!passkeys.length ? (
          <Text as="p" className="passkeys-empty" size="2">
            尚未建立通行金鑰。
          </Text>
        ) : (
          <ul className="passkeys">
            {labeledKeys.map(({ id, name, createdAt, lastUsedAt }) => (
              <li key={id}>
                <span className="passkey-symbol">
                  <LockClosedIcon aria-hidden />
                </span>
                <div>
                  <strong>{name}</strong>
                  <Text as="p" size="2">
                    <span>
                      建立於 <DateTime value={createdAt} />
                    </span>
                    <span>
                      {lastUsedAt === null ? (
                        "尚未使用"
                      ) : (
                        <>
                          最後使用於 <DateTime value={lastUsedAt} />
                        </>
                      )}
                    </span>
                  </Text>
                </div>
                <Button
                  type="button"
                  color="red"
                  variant="ghost"
                  aria-label={`移除 ${name}`}
                  disabled={busy || lastRequired || (!tokenEnabled && !canVerify)}
                  onClick={() => setConfirmation({ action: "remove", id, name })}
                >
                  移除
                </Button>
              </li>
            ))}
          </ul>
        )}
        {lastRequired && (
          <Text as="p" size="2">
            僅限通行金鑰登入時，無法移除最後一組。請先新增另一組或重新啟用管理金鑰。
          </Text>
        )}
      </section>

      <section>
        <div className="security-row">
          <Heading as="h2" size="4" id="token-title">
            <LockClosedIcon aria-hidden />
            管理金鑰
          </Heading>
          <Flex align="center" gap="3">
            <Text size="2">{tokenEnabled ? "已啟用" : "已停用"}</Text>
            <Switch
              size="3"
              aria-labelledby="token-title"
              aria-describedby="token-hint"
              checked={tokenEnabled}
              disabled={busy || !canVerify || !passkeys.length}
              onCheckedChange={() =>
                setConfirmation({ action: tokenEnabled ? "disable" : "enable" })
              }
            />
          </Flex>
        </div>
        <Text as="p" id="token-hint" size="2">
          {tokenEnabled
            ? "可用 ADMIN_TOKEN 登入或呼叫管理 API。"
            : "目前僅限通行金鑰登入，管理 API 不接受 ADMIN_TOKEN。"}
          {!passkeys.length
            ? "如要停用，請先建立通行金鑰。"
            : !canVerify
              ? "請改用支援通行金鑰的裝置變更設定。"
              : "變更設定時，需使用通行金鑰再次驗證。"}
        </Text>
      </section>
      <section>
        <Heading as="h2" size="4">
          <ShieldIcon />
          無法使用通行金鑰？
        </Heading>
        <Text as="p" size="2">
          {tokenEnabled
            ? "請妥善保存部署時設定的 ADMIN_TOKEN。換裝置或遺失通行金鑰時，可以用這組管理金鑰登入，再回來新增或移除通行金鑰。"
            : recovery}
        </Text>
      </section>
      {confirmation && (
        <VerifyDialog
          access={access}
          busy={busy}
          onUpdate={onUpdate}
          confirmation={confirmation}
          onClose={() => setConfirmation(undefined)}
        />
      )}
    </div>
  )
}
