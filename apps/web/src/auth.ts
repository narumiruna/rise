import type { AdminStatus, AgentSettings, Chat, PasskeyAction } from "@narumitw/rise-contracts"
import type { MessageId } from "./i18n"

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

export const expired = "auth.sessionExpired"
export const recovery = "auth.recovery"

export function authError(err: unknown): MessageId {
  if (err instanceof DOMException) {
    if (err.name === "InvalidStateError") return "auth.alreadyRegistered"
    if (err.name === "SecurityError") return "auth.invalidOrigin"
    if (err.name === "NotSupportedError") return "auth.unsupported"
    return "auth.cancelled"
  }
  if (err instanceof Response) {
    if (err.status === 400) return "auth.invalidInput"
    if (err.status === 403) return "auth.verificationFailed"
    if (err.status === 409) return "auth.conflict"
    if (err.status === 429) return "auth.rateLimited"
  }
  return "auth.unknownResult"
}

export function shouldRefresh(err: unknown) {
  return (
    !(err instanceof DOMException) &&
    (!(err instanceof Response) || ![400, 429].includes(err.status))
  )
}
