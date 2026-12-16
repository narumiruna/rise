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
  customOrigins: string[]
}
export type ProviderAction =
  | { action: "save"; provider: CustomProvider }
  | { action: "remove" | "disconnect" | "useSecret" | "login"; id: string }
  | { action: "cancel"; id: string; operationId: string }
  | { action: "setKey"; id: string; key: string; endpoint?: string }

export const fileTools = ["read", "grep", "write", "edit", "bash"] as const
export type FileTool = (typeof fileTools)[number]
export function canModifyFiles(tool: FileTool) {
  return tool !== "read" && tool !== "grep"
}
export type ToolGrant = { chatId: number; tool: FileTool; pool: string }
export type WorkerAction =
  | { action: "create"; pool: string; description: string }
  | { action: "deletePool"; pool: string }
  | { action: "enroll"; pool: string }
  | { action: "revoke"; id: string }
  | { action: "grant"; chatId: number; tool: FileTool; pool: string | null }

export type WorkerSettings = {
  pools: { name: string; description: string }[]
  workers: {
    id: string
    name: string
    pool: string
    online: boolean
    lastSeen: number | null
    tools: FileTool[]
    active: number
    capacity: number
  }[]
  grants: ToolGrant[]
  jobs: {
    id: string
    chatId: number
    pool: string
    workerId: string | null
    tool: FileTool
    status: "running" | "succeeded" | "failed" | "cancelled" | "unknown" | "timeout" | "unavailable"
    createdAt: number
  }[]
  registration?: { token: string; expiresAt: number }
}

export type Chat = { id: number; paused: boolean }
export type Change = { id: number; action: "approve" | "pause" | "resume" | "revoke" }
