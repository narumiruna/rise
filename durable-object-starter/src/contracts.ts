export type Chat = { id: number; paused: boolean }
export type Change = { id: number; action: "approve" | "pause" | "resume" | "revoke" }
