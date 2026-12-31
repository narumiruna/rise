export type AdminStatus = {
  tokenEnabled: boolean
  hasPasskeys: boolean
  session: {
    method: "token" | "passkey"
    showPrompt: boolean
    verifiedAt: number
    passkeys: { id: string; name: string; createdAt: number; lastUsedAt: number | null }[]
  } | null
}

export type PasskeyAction =
  | { action: "login" | "register" | "enable" | "disable" | "reauth" }
  | { action: "remove"; id: string }

export type AgentModel = { provider: string; modelId: string }
export type AgentPolicy = { current: AgentModel; allowed: AgentModel[]; thinkingLevel: string }
export type CustomProvider = { id: string; name: string; endpoint: string; modelIds: string[] }
export type AgentProvider = {
  id: string
  name: string
  models: { id: string; name: string; thinkingLevels: string[] }[]
  missingSecret: string | null
  unavailable?: string
  source: "binding" | "secret" | "apiKey" | "oauth" | null
  credentialUnreadable: boolean
  secretAvailable: boolean
  apiKey: boolean
  oauth: boolean
  endpoint?: string
}
export type CodexStatus =
  | { state: "unavailable" | "disconnected" | "starting" | "connected" | "failed" }
  | { state: "pending"; code: string; expiresAt: number }
export type ProviderLogin = {
  id: string
  provider: string
  state: "starting" | "pending" | "failed"
  code?: string
  url?: string
  expiresAt: number
}
export type AgentSettings = AgentPolicy & {
  providers: AgentProvider[]
  codex: CodexStatus
  login: ProviderLogin | null
  encryptionAvailable: boolean
}
export type ProviderAction =
  | { action: "save"; provider: CustomProvider }
  | { action: "remove" | "disconnect" | "useSecret" | "login"; id: string }
  | { action: "cancel"; id: string; operationId: string }
  | { action: "setKey"; id: string; key: string; endpoint?: string }

export type Chat = { id: number; paused: boolean }
export type Change = { id: number; action: "approve" | "pause" | "resume" | "revoke" }

export type GitSettings = { enabled: boolean; revision: number }

export type McpAuthMode = "none" | "bearer" | "oauth"
export type McpServer = {
  id: string
  endpoint: string
  revision: string
  enabled: boolean
  authMode: McpAuthMode
  hasToken: boolean
  reconnect: boolean
  lastTest?: { at: number; count: number | null }
}

export type McpSettings = {
  encryptionAvailable: boolean
  servers: McpServer[]
}

export type McpConnection = {
  id: string
  endpoint: string
  revision?: string
  authMode: McpAuthMode
  token?: string | null
  draft?: string
}

export type McpTool = {
  name: string
  description: string
  hint: "read" | "write" | "destructive" | "unknown"
}

export type McpOAuthInfo = {
  issuer: string
  oauthOrigins: string[]
  redirectUrl: string
  scope: string
  registration: "registered" | "dynamic" | "manual"
  fingerprint: string
}

export type McpDiscovery =
  | { tools: McpTool[]; connection: McpConnection }
  | { oauth: McpOAuthInfo; connection?: McpConnection }
  | { confirmOrigin: string; oauthOrigins: string[]; connection: McpConnection }

export type McpOAuthRedirect = { authorizationUrl: string; cancel: string }

export type McpOAuthStart = McpConnection & {
  oauthOrigins?: string[]
  fingerprint: string
  clientId?: string
  clientSecret?: string
}

export type McpError =
  | "invalid"
  | "origin"
  | "conflict"
  | "encryption"
  | "authentication"
  | "unexpectedScope"
  | "registration"
  | "expired"
  | "timeout"
  | "upstream"
  | "limit"

export type McpAction =
  | ({ action: "save"; enabled: boolean } & McpConnection)
  | { action: "toggle"; id: string; revision: string; enabled: boolean }
  | { action: "remove"; id: string; revision: string }
