import type { McpFetch } from "@earendil-works/pi-mcp"
import {
  type AuthorizationServerMetadata,
  discoverAuthorizationServerMetadata,
  discoverProtectedResourceMetadata,
  exchangeAuthorizationCode,
  type OAuthClientInformation,
  OAuthError,
  type OAuthTokens,
  parseWwwAuthenticate,
  refreshAuthorization,
  registerClient,
  selectResource,
  startAuthorization,
} from "@earendil-works/pi-mcp/oauth"
import type { McpError, McpOAuthInfo, McpOAuthStart } from "@narumitw/rise-contracts"
import { validOrigin } from "@narumitw/rise-contracts/endpoints"
import { readJson } from "./json"
import { digest } from "./sessions"

export class McpFailure extends Error {
  constructor(
    readonly code: McpError,
    readonly status = 409,
  ) {
    super(code)
  }
}

export class RejectedClient extends McpFailure {
  constructor() {
    super("authentication", 502)
  }
}

function checkClient(code: string) {
  if (code === "invalid_client" || code === "unauthorized_client") throw new RejectedClient()
}

function tokenFailure(error: unknown): never {
  if (error instanceof OAuthError) {
    checkClient(error.code)
    if (error.code === "invalid_grant") throw new McpFailure("authentication", 502)
  }
  throw error
}

export function check(ok: unknown, code: McpError = "conflict", status?: number): asserts ok {
  if (!ok) throw new McpFailure(code, status)
}

type Issuer = {
  oauthOrigins: string[]
  metadata: AuthorizationServerMetadata
  redirectUrl: string
  resource: string
  scope: string
}
type Client = Issuer & { clientInformation: OAuthClientInformation; registeredScope?: string }
export type Pending = Client & { codeVerifier: string }
export type Credentials = Client & { access: string; refresh?: string; expires?: number }

export class ConfirmOrigin extends McpFailure {
  constructor(readonly origin: string) {
    super("origin", 400)
  }
}

function destinations(info: Issuer) {
  return [new URL(info.resource).origin, ...(info.oauthOrigins ?? [])]
}

function approved(value: string, origins: string[], maxLength = 2048) {
  const url = new URL(value)
  check(
    validOrigin(url.origin) &&
      (value === url.origin || value.startsWith(`${url.origin}/`)) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      value.length <= maxLength,
    "origin",
    400,
  )
  if (!origins.includes(url.origin)) throw new ConfirmOrigin(url.origin)
  return url
}

export function validateIssuer(info: Issuer, origins = destinations(info)) {
  const { metadata } = info
  for (const endpoint of [
    metadata.issuer,
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
  ]) {
    if (endpoint) check(!approved(endpoint, origins).search, "origin", 400)
  }
  return origins
}

// Discovery only performs GETs. Each other step gets one POST to an exact,
// previously checked endpoint. Never follow a redirect with OAuth credentials.
function boundedFetch(origins: string[], current: () => boolean, post?: string): McpFetch {
  const timeout = AbortSignal.timeout(5000)
  let remaining = post ? 1 : 5
  return async (input, init) => {
    const url = approved(String(input), origins)
    check(
      post ? init?.method === "POST" && url.href === new URL(post).href : !init?.method,
      "origin",
      400,
    )
    check(remaining-- > 0, "limit")
    check(current())
    const response = await fetch(url, { ...init, redirect: "error", signal: timeout })
    if (!response.ok && !post) {
      await response.body?.cancel()
      return new Response(null, { status: response.status })
    }
    const body = await readJson(response)
    check(body, "upstream", 502)
    return Response.json(body, { status: response.status })
  }
}

const offlineAccess = "offline_access"

// Reserve one extra scope and its separator, regardless of token order.
export function fitsScopeLimit(scope: string) {
  const max = 2048
  return (
    scope.length <= max ||
    (scope.length <= max + 1 + offlineAccess.length && covers(scope, offlineAccess))
  )
}

export async function discoverIssuer(
  endpoint: string,
  origin: string,
  header: string,
  origins: string[],
  current: () => boolean,
): Promise<Issuer> {
  const { resourceMetadataUrl, scope } = parseWwwAuthenticate(header)
  const request = boundedFetch(origins, current)
  const resourceInfo = await discoverProtectedResourceMetadata(endpoint, {
    resourceMetadataUrl,
    fetch: request,
  })
  const resource = selectResource(endpoint, resourceInfo)
  const issuer = resourceInfo.authorization_servers?.[0]
  check(
    resource &&
      !approved(resource, origins).search &&
      resource.replace(/\/$/, "") === endpoint.replace(/\/$/, "") &&
      issuer &&
      !approved(issuer, origins).search,
    "authentication",
    502,
  )
  const metadata = await discoverAuthorizationServerMetadata(issuer, { fetch: request })
  check(
    metadata?.issuer === issuer &&
      metadata.code_challenge_methods_supported?.includes("S256") &&
      metadata.response_types_supported.includes("code") &&
      (!metadata.grant_types_supported ||
        metadata.grant_types_supported.includes("authorization_code")),
    "authentication",
    502,
  )
  const issuerKey = (await digest(issuer))
    .replaceAll("/", "_")
    .replaceAll("+", "-")
    .replaceAll("=", "")
  // Only remember destinations in this discovery, not all the origins
  // offered by the browser or a previous registration.
  const serverOrigin = new URL(endpoint).origin
  const oauthOrigins = [
    ...new Set(
      [
        resourceMetadataUrl?.origin,
        new URL(issuer).origin,
        new URL(metadata.authorization_endpoint).origin,
        new URL(metadata.token_endpoint).origin,
        metadata.registration_endpoint && new URL(metadata.registration_endpoint).origin,
      ].filter((value): value is string => !!value && value !== serverOrigin),
    ),
  ]
  // Some issuers advertise offline_access even when the resource omits it.
  // Request it up front without replacing the provider's default scopes.
  const requested = scope ?? resourceInfo.scopes_supported?.join(" ") ?? ""
  const addOfflineAccess =
    requested.trim() &&
    metadata.scopes_supported?.includes(offlineAccess) &&
    (!metadata.grant_types_supported || metadata.grant_types_supported.includes("refresh_token")) &&
    !covers(requested, offlineAccess)
  const info: Issuer = {
    oauthOrigins,
    resource,
    scope: addOfflineAccess ? `${requested} ${offlineAccess}` : requested,
    redirectUrl: `${origin}/api/agent/mcp/oauth/callback/${issuerKey}`,
    metadata: {
      issuer,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      authorization_endpoint: metadata.authorization_endpoint,
      token_endpoint: metadata.token_endpoint,
      registration_endpoint: metadata.registration_endpoint,
      token_endpoint_auth_methods_supported: metadata.token_endpoint_auth_methods_supported,
      authorization_response_iss_parameter_supported:
        metadata.authorization_response_iss_parameter_supported,
    },
  }
  validateIssuer(info, origins)
  check(fitsScopeLimit(info.scope) && JSON.stringify(info).length <= 12288, "limit")
  return info
}

function covers(registered: string, requested: string) {
  const allowed = new Set(registered.split(" "))
  return requested.split(" ").every((s) => !s || allowed.has(s))
}

export type PublicRegistration = {
  key: string
  scope: string
  registeredScope: string
  expires: number
}

export async function proposal(
  info: Issuer,
  prior?: Credentials,
  registered?: PublicRegistration & { clientId: string },
  status?: { requestedScope?: string; clientRejected?: boolean },
) {
  const { metadata, resource, redirectUrl } = info
  // Starting a step-up consumes the unpublished draft. Keep its reviewed
  // scope bound to the original discovery for a retry after consent denial.
  const key = metadata.registration_endpoint && (await digest(JSON.stringify(info)))
  const retry =
    registered && registered.key === key && registered.expires > Date.now() ? registered : undefined
  if (retry) info = { ...info, scope: retry.scope }
  let client =
    prior &&
    prior.resource === resource &&
    prior.redirectUrl === redirectUrl &&
    prior.metadata.issuer === metadata.issuer &&
    prior.metadata.token_endpoint === metadata.token_endpoint &&
    prior.metadata.authorization_endpoint === metadata.authorization_endpoint
      ? prior.clientInformation
      : undefined
  // A challenge can change the consent proposal, never the live grant or a refresh.
  let registeredScope: string | undefined
  if (prior && client === prior.clientInformation) {
    if (status?.requestedScope) {
      const scopes = [info.scope, prior.scope, status.requestedScope]
        .flatMap((s) => s.split(" "))
        .filter(Boolean)
      const scope = [...new Set(scopes)].join(" ")
      check(fitsScopeLimit(scope), "limit")
      info = { ...info, scope }
    }
    // No registration metadata for a manual or legacy client: only assume
    // scopes from its last consent. Offer replacement before expanding them.
    const coverage = prior.registeredScope ?? prior.scope
    if (status?.clientRejected || !covers(coverage, info.scope)) client = undefined
    else registeredScope = coverage
  }
  // Match the final scope proposal, including a step-up requested by a tool.
  // Retry a public DCR registration only within its original consent window.
  let registration: Pick<PublicRegistration, "key" | "expires"> | undefined
  if (
    retry &&
    (!client || client.client_id === retry.clientId) &&
    covers(retry.registeredScope ?? retry.scope, info.scope)
  ) {
    client ??= { client_id: retry.clientId }
    registeredScope = retry.registeredScope ?? retry.scope
    registration = { key: retry.key, expires: retry.expires }
  } else if (!client && key) {
    registration = { key, expires: Date.now() + 600000 }
  }
  const oauth: McpOAuthInfo = {
    oauthOrigins: info.oauthOrigins,
    issuer: metadata.issuer,
    scope: info.scope,
    redirectUrl,
    registration: client ? "registered" : metadata.registration_endpoint ? "dynamic" : "manual",
    fingerprint: await digest(JSON.stringify([info, client?.client_id])),
  }
  return { info, client, oauth, registeredScope, registration }
}

export async function beginLogin(
  input: McpOAuthStart,
  plan: Awaited<ReturnType<typeof proposal>>,
  current: () => boolean,
) {
  const { info, oauth } = plan
  const origins = destinations(info)
  const { metadata, redirectUrl, scope } = info
  check(input.fingerprint === oauth.fingerprint)
  let registeredScope = input.clientId ? scope : (plan.registeredScope ?? scope)
  let clientInformation = input.clientId
    ? { client_id: input.clientId, client_secret: input.clientSecret }
    : plan.client
  // Build the PKCE URL before any registration. Reserve room for the
  // provider-assigned client ID (at most nine encoded bytes per UTF-16 unit).
  const state = crypto.randomUUID()
  const { authorizationUrl, codeVerifier } = await startAuthorization(metadata.issuer, {
    ...info,
    clientInformation: clientInformation ?? { client_id: "" },
    state,
  })
  const maxUrl = 16 * 1024
  const maxClientId = 1024
  check(authorizationUrl.href.length + (clientInformation ? 0 : 9 * maxClientId) <= maxUrl, "limit")
  approved(authorizationUrl.href, origins, maxUrl)
  if (!clientInformation) {
    const register = metadata.registration_endpoint
    check(register, "registration")
    const result = await registerClient(metadata.issuer, {
      metadata,
      scope,
      clientMetadata: {
        client_name: "Rise",
        application_type: "web",
        redirect_uris: [redirectUrl],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      },
      fetch: boundedFetch(origins, current, register),
    }).catch(() => {
      throw new McpFailure("registration")
    })
    check(
      result.redirect_uris.length === 1 &&
        result.redirect_uris[0] === redirectUrl &&
        typeof result.client_id === "string" &&
        !!result.client_id &&
        result.client_id.length <= maxClientId &&
        (!result.token_endpoint_auth_method || result.token_endpoint_auth_method === "none") &&
        (!result.client_secret || result.client_secret.length <= 8192),
      "registration",
    )
    registeredScope = result.scope ?? scope
    check(
      typeof registeredScope === "string" &&
        fitsScopeLimit(registeredScope) &&
        covers(registeredScope, scope),
      "registration",
    )
    clientInformation = { client_id: result.client_id, client_secret: result.client_secret }
    authorizationUrl.searchParams.set("client_id", result.client_id)
  }
  check(current())
  const pending: Pending = { ...info, clientInformation, registeredScope, codeVerifier }
  return { pending, state, authorizationUrl: authorizationUrl.href }
}

function credentials(client: Client, tokens: OAuthTokens): Credentials {
  const { access_token: access, refresh_token: refresh, expires_in: seconds, scope } = tokens
  check(
    tokens.token_type.toLowerCase() === "bearer" &&
      /^[a-zA-Z0-9._~+/-]+=*$/.test(access) &&
      access.length <= 8192 &&
      (!refresh || refresh.length <= 8192),
    "authentication",
    502,
  )
  check(
    seconds === undefined || (seconds > 0 && Number.isSafeInteger(seconds * 1000)),
    "authentication",
    502,
  )
  check(!scope || fitsScopeLimit(scope), "authentication", 502)
  check(
    !scope || !client.scope || scope.split(" ").every((s) => client.scope.split(" ").includes(s)),
    "unexpectedScope",
    502,
  )
  return {
    ...client,
    scope: scope ?? client.scope,
    access,
    refresh,
    expires: seconds ? Date.now() + seconds * 1000 : undefined,
  }
}

// RFC 6749 §2.3.1 encodes each component as form data before HTTP Basic.
// Leave public clients and client_secret_post to the SDK.
function basicAuthentication({ clientInformation, metadata }: Client) {
  const { client_id, client_secret } = clientInformation
  const methods = metadata.token_endpoint_auth_methods_supported
  if (!client_secret || (methods?.length && !methods.includes("client_secret_basic"))) return
  const form = (value: string) => new URLSearchParams([["", value]]).toString().slice(1)
  return (headers: Headers) =>
    headers.set("Authorization", `Basic ${btoa(`${form(client_id)}:${form(client_secret)}`)}`)
}

// Use Pi's single-request primitives. The interactive helper can repeat an
// invalid code exchange; the transport helper can replay a dispatched call.
export async function finishLogin(
  { codeVerifier, ...client }: Pending,
  { code, iss, error }: { code?: string; iss?: string; error?: string },
  current: () => boolean,
) {
  const origins = validateIssuer(client)
  const { metadata } = client
  if (iss !== undefined || metadata.authorization_response_iss_parameter_supported)
    check(iss === metadata.issuer, "expired")
  // A provider can reject the client before issuing a code. Consent denial
  // and malformed replies must not mark a working registration as rejected.
  if (error !== undefined && code === undefined) checkClient(error)
  check(error === undefined && code, "expired")
  const tokens = await exchangeAuthorizationCode(metadata.issuer, {
    ...client,
    addClientAuthentication: basicAuthentication(client),
    codeVerifier,
    code,
    fetch: boundedFetch(origins, current, metadata.token_endpoint),
  }).catch(tokenFailure)
  return credentials(client, tokens)
}

export async function refreshLogin(client: Credentials, current: () => boolean) {
  const { metadata, refresh } = client
  const origins = validateIssuer(client)
  check(refresh, "authentication", 502)
  const tokens = await refreshAuthorization(metadata.issuer, {
    ...client,
    addClientAuthentication: basicAuthentication(client),
    refreshToken: refresh,
    fetch: boundedFetch(origins, current, metadata.token_endpoint),
  }).catch(tokenFailure)
  return credentials(client, tokens)
}
