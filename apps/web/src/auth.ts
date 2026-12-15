import type { AdminStatus, AgentSettings, Chat, PasskeyAction } from "@narumitw/rise-contracts"

export type Access = {
  tokenEnabled: boolean
  session: NonNullable<AdminStatus["session"]>
}
export type Dashboard = { access: Access; chats: Chat[]; agent: AgentSettings }

export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...options,
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: options?.body ? { "Content-Type": "application/json" } : undefined,
  })
  if (!response.ok) throw response
  return response.json()
}

export function post<T>(path: string, body: unknown) {
  return request<T>(path, { method: "POST", body: JSON.stringify(body) })
}

export async function auth(
  path: "status" | "token" | "logout" | "prompt" | "remove" | "verify",
  body?: unknown,
) {
  const url = `/api/auth/${path}`
  const status = await (path === "status"
    ? request<AdminStatus>(url)
    : post<AdminStatus>(url, body))
  if (
    typeof status.tokenEnabled !== "boolean" ||
    typeof status.hasPasskeys !== "boolean" ||
    (status.session !== null && !Array.isArray(status.session?.passkeys))
  ) {
    throw new Error("Invalid admin status")
  }
  return status
}

// External authenticators can work even without a platform authenticator.
export const canVerify =
  window.isSecureContext &&
  typeof window.PublicKeyCredential === "function" &&
  typeof PublicKeyCredential.prototype.toJSON === "function" &&
  typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
  typeof navigator.credentials?.get === "function"

export const canRegister =
  canVerify &&
  typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
  typeof navigator.credentials.create === "function"

export async function passkey(action: PasskeyAction, name?: string) {
  const path = "/api/auth/options"
  let credential: Credential | null
  if (action.action === "register") {
    const options = await post<PublicKeyCredentialCreationOptionsJSON>(path, action)
    credential = await navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
    })
  } else {
    const options = await post<PublicKeyCredentialRequestOptionsJSON>(path, action)
    credential = await navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
    })
  }
  if (!(credential instanceof PublicKeyCredential)) throw new DOMException("", "NotAllowedError")
  return auth("verify", { ...action, credential: credential.toJSON(), name })
}

export const expired = "登入已失效，請重新登入。"
export const recovery =
  "若所有通行金鑰都無法使用，請由具備 Cloudflare 部署權限的人員更換 ADMIN_TOKEN 並重新部署，即可重新啟用管理金鑰。"

export function authError(err: unknown) {
  if (err instanceof DOMException) {
    if (err.name === "InvalidStateError") return "此裝置已有通行金鑰，請改用其他裝置或密碼管理器。"
    if (err.name === "SecurityError")
      return "無法在此網址驗證通行金鑰，請確認管理網址與 HTTPS 設定。"
    if (err.name === "NotSupportedError") return "此裝置不支援這項驗證，請改用其他裝置。"
    return "已取消、驗證逾時或找不到通行金鑰。請重試或改用其他裝置。"
  }
  if (err instanceof Response) {
    if (err.status === 400) return "資料格式有誤，請檢查輸入後重試。"
    if (err.status === 403) return "驗證失敗或已逾時，請確認金鑰後重試。"
    if (err.status === 409) return "金鑰已存在或設定已變更，請確認目前狀態後再試。"
    if (err.status === 429) return "嘗試次數過多，請稍後再試。"
  }
  return "無法確認操作結果，請檢查目前狀態後再試。"
}

export function shouldRefresh(err: unknown) {
  return (
    !(err instanceof DOMException) &&
    (!(err instanceof Response) || ![400, 429].includes(err.status))
  )
}
