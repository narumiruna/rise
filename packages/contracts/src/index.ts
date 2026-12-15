export type AgentModel = { provider: string; modelId: string }
export type AgentProvider = {
  id: string
  name: string
  models: { id: string; name: string }[]
  missingSecret: string | null
}
export type CodexStatus =
  | { state: "unavailable" | "disconnected" | "starting" | "connected" | "failed" }
  | { state: "pending"; code: string; expiresAt: number }

export type AgentSettings = { current: AgentModel; providers: AgentProvider[]; codex: CodexStatus }

export type Chat = { id: number; paused: boolean }
export type Change = { id: number; action: "approve" | "pause" | "resume" | "revoke" }
