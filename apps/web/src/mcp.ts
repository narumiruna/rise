import type {
  McpAuthMode,
  McpConnection,
  McpDiscovery,
  McpError,
  McpServer,
} from "@narumitw/rise-contracts"
import type { MessageId } from "./i18n"

export const mcpPath = "/api/agent/mcp"
export type AuthChoice = McpAuthMode | "auto"
export type Fields = { id: string; endpoint: string; mode: AuthChoice }

const errors = {
  invalid: "mcp.invalid",
  origin: "mcp.origin",
  conflict: "mcp.conflict",
  encryption: "mcp.encryption",
  authentication: "mcp.authentication",
  unexpectedScope: "mcp.unexpectedScope",
  registration: "mcp.registration",
  expired: "mcp.expired",
  timeout: "mcp.timeout",
  upstream: "mcp.upstream",
  limit: "mcp.limit",
} as const satisfies Record<McpError, MessageId>

// Only display known messages, never an upstream error or a URL parameter.
export function mcpError(code: unknown): MessageId {
  return typeof code === "string" && Object.hasOwn(errors, code)
    ? errors[code as McpError]
    : "admin.failed"
}

export function takeMcpReturn({ location, history } = window) {
  const { hash, pathname, search } = location
  if (!hash || new URLSearchParams(search).get("section") !== "MCP Servers") return
  history.replaceState(null, "", pathname + search)
  const params = new URLSearchParams(hash.slice(1))
  const draft = params.get("draft")
  if (params.size === 1 && draft && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(draft))
    return { draft }
  return { error: mcpError(params.get("error") ?? "expired") }
}

export function validId(id: string) {
  return /^[a-z][a-z0-9-]{0,31}$/.test(id)
}

export function canKeepToken(server: McpServer | undefined, endpoint: string) {
  return server?.authMode === "bearer" && server.hasToken && server.endpoint === endpoint
}

export function connection(
  { id, endpoint, mode }: Fields,
  server?: McpServer,
  token?: string,
  draft?: string,
): McpConnection {
  const result: McpConnection = { id, endpoint, authMode: mode === "auto" ? "none" : mode }
  if (server) result.revision = server.revision
  if (result.authMode === "bearer") {
    if (token) result.token = token
    else if (!canKeepToken(server, endpoint)) throw new Error("Missing Bearer token")
  } else if (result.authMode === "none" && server?.authMode === "bearer") {
    result.token = null
  } else if (result.authMode === "oauth" && draft) {
    result.draft = draft
  }
  return result
}

export type OriginRequest = Extract<McpDiscovery, { confirmOrigin: string }>

// Only an explicit approval resumes discovery. Never carry a Bearer token into OAuth.
export function approveOrigin({ connection, oauthOrigins, confirmOrigin }: OriginRequest) {
  const { id, endpoint, revision, draft } = connection
  return {
    id,
    endpoint,
    revision,
    draft,
    authMode: "oauth",
    login: true,
    oauthOrigins: [...oauthOrigins, confirmOrigin],
  }
}

export function authorizationUrl(value: string, endpoint: string, oauthOrigins: string[]) {
  const url = new URL(value)
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (url.origin !== new URL(endpoint).origin && !oauthOrigins.includes(url.origin))
  )
    throw new Error("Invalid authorization URL")
  return url.href
}
