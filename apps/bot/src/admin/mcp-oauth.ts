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

function tokenFailure(error: unknown): never {
  if (error instanceof OAuthError) {
    if (error.code === "invalid_client" || error.code === "unauthorized_client")
      throw new RejectedClient()
    if (error.code === "invalid_grant") throw new McpFailure("authentication", 502)
  }
  throw error
}

export function check(ok: unknown, code: McpError = "conflict", status?: number): asserts ok {
  if (!ok) throw new McpFailure(code, status)
}

type Issuer = {
  metadata: AuthorizationServerMetadata
  redirectUrl: string
  resource: string
  scope: string
}
type Client = Issuer & { clientInformation: OAuthClientInformation; registeredScope?: string }
export type Pending = Client & { codeVerifier: string }
export type Credentials = Client & { access: string; refresh?: string; expires?: number }

function approved(value: string, origins: string[]) {
  const url = new URL(value)
  check(
    url.protocol === "https:" &&
      origins.includes(url.origin) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      value.length <= 2048,
    "origin",
    400,
  )
  return url
}

export function validateIssuer({ metadata }: Issuer, origins: string[]) {
  for (const endpoint of [
    metadata.issuer,
    metadata.authorization_endpoint,
    metadata.token_endpoint,
    metadata.registration_endpoint,
  ]) {
    if (endpoint) check(!approved(endpoint, origins).search, "origin", 400)
  }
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
  const info: Issuer = {
    resource,
    scope: scope ?? resourceInfo.scopes_supported?.join(" ") ?? "",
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
  check(info.scope.length <= 2048 && JSON.stringify(info).length <= 12288, "limit")
  return info
}

function covers(registered: string, requested: string) {
  const allowed = new Set(registered.split(" "))
  return requested.split(" ").every((s) => !s || allowed.has(s))
}

export async function proposal(
  info: Issuer,
  prior?: Credentials,
  registeredId?: string,
  requestedScope?: string,
) {
  const { metadata, resource, redirectUrl } = info
  let client =
    prior &&
    prior.resource === resource &&
    prior.redirectUrl === redirectUrl &&
    prior.metadata.issuer === metadata.issuer &&
    prior.metadata.token_endpoint === metadata.token_endpoint &&
    prior.metadata.authorization_endpoint === metadata.authorization_endpoint
      ? prior.clientInformation
      : registeredId
        ? { client_id: registeredId }
        : undefined
  // A challenge can change the consent proposal, never the live grant or a refresh.
  let registeredScope: string | undefined
  if (prior && client === prior.clientInformation) {
    if (requestedScope) {
      const scopes = [info.scope, prior.scope, requestedScope]
        .flatMap((s) => s.split(" "))
        .filter(Boolean)
      const scope = [...new Set(scopes)].join(" ")
      check(scope.length <= 2048, "limit")
      info = { ...info, scope }
    }
    // No registration metadata for a manual or legacy client: only assume
    // scopes from its last consent. Offer replacement before expanding them.
    registeredScope = prior.registeredScope ?? prior.scope
    if (!covers(registeredScope, info.scope)) client = undefined
  }
  const oauth: McpOAuthInfo = {
    issuer: metadata.issuer,
    scope: info.scope,
    redirectUrl,
    registration: client ? "registered" : metadata.registration_endpoint ? "dynamic" : "manual",
    fingerprint: await digest(JSON.stringify([info, client?.client_id])),
  }
  return { info, client, oauth, registeredScope }
}

export async function beginLogin(
  input: McpOAuthStart,
  plan: Awaited<ReturnType<typeof proposal>>,
  origins: string[],
  current: () => boolean,
) {
  const { info, oauth } = plan
  const { metadata, redirectUrl, scope } = info
  check(input.fingerprint === oauth.fingerprint)
  let registeredScope = input.clientId ? scope : (plan.registeredScope ?? scope)
  let clientInformation = input.clientId
    ? { client_id: input.clientId, client_secret: input.clientSecret }
    : plan.client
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
        !!result.client_id &&
        result.client_id.length <= 1024 &&
        (!result.token_endpoint_auth_method || result.token_endpoint_auth_method === "none") &&
        (!result.client_secret || result.client_secret.length <= 8192),
      "registration",
    )
    registeredScope = result.scope ?? scope
    check(
      typeof registeredScope === "string" &&
        registeredScope.length <= 2048 &&
        covers(registeredScope, scope),
      "registration",
    )
    clientInformation = { client_id: result.client_id, client_secret: result.client_secret }
  }
  const state = crypto.randomUUID()
  const { authorizationUrl, codeVerifier } = await startAuthorization(metadata.issuer, {
    ...info,
    clientInformation,
    state,
  })
  approved(authorizationUrl.href, origins)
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
  check(
    !scope ||
      (scope.length <= 2048 &&
        (!client.scope || scope.split(" ").every((s) => client.scope.split(" ").includes(s)))),
    "authentication",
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

// Use Pi's single-request primitives. The interactive helper can repeat an
// invalid code exchange; the transport helper can replay a dispatched call.
export async function finishLogin(
  { codeVerifier, ...client }: Pending,
  code: string,
  iss: string | undefined,
  origins: string[],
  current: () => boolean,
) {
  validateIssuer(client, origins)
  const { metadata } = client
  if (iss !== undefined || metadata.authorization_response_iss_parameter_supported)
    check(iss === metadata.issuer, "expired")
  const tokens = await exchangeAuthorizationCode(metadata.issuer, {
    ...client,
    codeVerifier,
    code,
    fetch: boundedFetch(origins, current, metadata.token_endpoint),
  }).catch(tokenFailure)
  return credentials(client, tokens)
}

export async function refreshLogin(client: Credentials, origins: string[], current: () => boolean) {
  const { metadata, refresh } = client
  validateIssuer(client, origins)
  check(refresh, "authentication", 502)
  const tokens = await refreshAuthorization(metadata.issuer, {
    ...client,
    refreshToken: refresh,
    fetch: boundedFetch(origins, current, metadata.token_endpoint),
  }).catch(tokenFailure)
  return credentials(client, tokens)
}
