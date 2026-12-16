import type { PasskeyAction } from "@narumitw/rise-contracts"
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type WebAuthnCredential,
} from "@simplewebauthn/server"

export type Passkey = {
  credential: WebAuthnCredential
  origin: string
  name: string
  createdAt: number
  lastUsedAt: number | null
}

export function parseAction(body: Record<string, unknown>): PasskeyAction | undefined {
  const { action, id } = body
  if (action === "remove") {
    if (typeof id === "string" && id.length > 0 && id.length <= 1400) return { action, id }
  } else if (
    action === "register" ||
    action === "login" ||
    action === "reauth" ||
    action === "enable" ||
    action === "disable"
  ) {
    return { action }
  }
}

// Use only algorithms verified by Workers Web Crypto, for both negotiation and verification.
const supportedAlgorithmIDs = [-7, -257]

export function options(
  site: URL,
  userID: string,
  keys: Passkey[],
  action: PasskeyAction["action"],
) {
  const descriptors = keys.map(({ credential: { id, transports } }) => ({ id, transports }))
  if (action === "register") {
    return generateRegistrationOptions({
      rpID: site.hostname,
      rpName: "Rise",
      userName: "Rise 管理員",
      userID: new TextEncoder().encode(userID),
      supportedAlgorithmIDs,
      excludeCredentials: descriptors,
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
    })
  }
  return generateAuthenticationOptions({
    rpID: site.hostname,
    userVerification: "required",
    allowCredentials: action === "login" ? undefined : descriptors,
  })
}

export async function verify(
  site: URL,
  userID: string,
  keys: Passkey[],
  action: PasskeyAction["action"],
  challenge: string,
  input: unknown,
) {
  const expected = {
    expectedOrigin: site.origin,
    expectedRPID: site.hostname,
    expectedChallenge: challenge,
    requireUserVerification: true,
  }
  if (action === "register") {
    const response = input as RegistrationResponseJSON
    const result = await verifyRegistrationResponse({
      ...expected,
      response,
      supportedAlgorithmIDs,
    })
    if (!result.verified) return
    const { credential } = result.registrationInfo
    if (credential.id !== response.id || !credential.id || credential.id.length > 1400) return
    const transports = credential.transports
    if (
      transports &&
      (!Array.isArray(transports) ||
        transports.length > 10 ||
        transports.some((t) => typeof t !== "string" || t.length > 32))
    )
      return
    return credential
  }

  const response = input as AuthenticationResponseJSON
  const stored = keys.find((k) => k.credential.id === response.id)
  if (!stored) return
  // userID is an ASCII UUID (36 bytes); its base64 encoding needs no padding or URL escapes.
  const handle = response.response.userHandle
  if ((action === "login" || handle != null) && handle !== btoa(userID)) return
  const result = await verifyAuthenticationResponse({
    ...expected,
    response,
    credential: stored.credential,
  })
  if (!result.verified) return
  return { ...stored.credential, counter: result.authenticationInfo.newCounter }
}
