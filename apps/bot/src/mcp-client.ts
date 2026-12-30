import { McpClient, StreamableHttpTransport, type Tool } from "@earendil-works/pi-mcp"
import type { McpTool } from "@narumitw/rise-contracts"

export type McpTarget = { endpoint: string; token?: string; oauth?: boolean }
export type McpRecover = (
  rejected: string,
  status: 401 | 403,
  retry: boolean,
) => Promise<string | undefined>

export class McpChallenge extends Error {
  constructor(
    readonly header: string,
    readonly status: 401 | 403,
  ) {
    super("MCP authentication required")
  }
}

export class McpOutcomeUnknown extends Error {}

function describe({ name, description, annotations }: Tool): McpTool {
  const { readOnlyHint: read, destructiveHint: destructive } = annotations ?? {}
  const hint =
    read === true && destructive !== true
      ? "read"
      : destructive === true && read !== true
        ? "destructive"
        : read === false && destructive === false
          ? "write"
          : "unknown"
  return { name, description: description ?? "", hint }
}

// A transport, including any server session ID, belongs to just one operation.
async function connected<T>(
  target: McpTarget,
  permitted: () => Promise<boolean>,
  run: (client: McpClient, tools: Tool[], signal: AbortSignal) => Promise<T>,
  recover?: McpRecover,
  abort?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(7000)
  const signal = abort ? AbortSignal.any([timeout, abort]) : timeout
  const client = new McpClient({ name: "rise", version: "1", requestTimeoutMs: 7000 })
  let requests = 0
  let called = false
  let refreshed = false
  let token = target.token
  const transport = new StreamableHttpTransport({
    url: target.endpoint,
    openGetStream: false,
    maxMessageBytes: 256 * 1024,
    reconnect: { maxRetries: 0 },
    async fetch(url, init) {
      const method = typeof init?.body === "string" ? JSON.parse(init.body).method : undefined
      // A stateless header mismatch or a request for more input can make Pi
      // resubmit tools/call. Never send a second call, even with a fresh ID.
      if (method === "tools/call") {
        if (called) throw new McpOutcomeUnknown()
        called = true
      }
      const safe = ["initialize", "server/discover", "tools/list"].includes(method)
      for (;;) {
        if (++requests > 8 || String(url) !== new URL(target.endpoint).href || !(await permitted()))
          throw new Error("MCP request unavailable")
        signal.throwIfAborted()
        const headers = new Headers(init?.headers)
        if (token) headers.set("Authorization", `Bearer ${token}`)
        const response = await fetch(url, {
          ...init,
          headers,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        })
        const { status } = response
        if ((status !== 401 && status !== 403) || init?.method === "DELETE") return response
        const header = response.headers.get("WWW-Authenticate") ?? ""
        await response.body?.cancel()
        if (
          token &&
          target.oauth &&
          recover &&
          (status === 401 || header.includes("insufficient_scope")) &&
          (await permitted())
        ) {
          const retry = safe && !refreshed && status === 401
          const next = await recover(token, status, retry)
          if (retry && next) {
            token = next
            refreshed = true
            continue
          }
        }
        throw new McpChallenge(header, status)
      }
    },
  })
  try {
    await client.connect(transport)
    const tools = await client.listTools({ signal })
    if (
      tools.length > 256 ||
      new Set(tools.map((tool) => tool.name)).size !== tools.length ||
      tools.some((tool) => !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name))
    )
      throw new Error("Invalid MCP catalog")
    const result = await run(client, tools, signal)
    const output = typeof result === "string" ? result : JSON.stringify(result)
    if ((token && output.includes(token)) || (target.token && output.includes(target.token)))
      throw new Error("Invalid MCP result")
    return result
  } catch (error) {
    if (called) throw new McpOutcomeUnknown()
    signal.throwIfAborted()
    throw error
  } finally {
    await client.close()
  }
}

export function discoverMcp(
  target: McpTarget,
  permitted: () => Promise<boolean>,
  recover?: McpRecover,
) {
  return connected(target, permitted, async (_, tools) => tools.map(describe), recover)
}

export function runMcp(
  target: McpTarget,
  permitted: () => Promise<boolean>,
  call: { name: string; arguments?: Record<string, unknown> } | undefined,
  recover: McpRecover,
  abort?: AbortSignal,
) {
  return connected(
    target,
    permitted,
    async (client, tools, signal) => {
      if (!call)
        return JSON.stringify(
          tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        )
      if (!tools.some((tool) => tool.name === call.name)) throw new Error("Tool not available")
      const result = await client.callTool(call.name, call.arguments ?? {}, { signal })
      if (result.isError) throw new Error("MCP tool failed")
      const text = result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
      if (text) return text
      if (result.structuredContent) return JSON.stringify(result.structuredContent)
      if (result.content.length) throw new Error("MCP result is not text")
      return ""
    },
    recover,
    abort,
  )
}
