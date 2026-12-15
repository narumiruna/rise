export type AgentModel = { provider: string; modelId: string }
export type AgentProvider = {
  id: string
  name: string
  models: { id: string; name: string }[]
  missingSecret: string | null
}
export type AgentSettings = { current: AgentModel; providers: AgentProvider[] }

export type Chat = { id: number; paused: boolean }
export type Change = { id: number; action: "approve" | "pause" | "resume" | "revoke" }
