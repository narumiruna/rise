import { McpClient, StreamableHttpTransport, type Tool } from "@earendil-works/pi-mcp"
import { parseWwwAuthenticate } from "@earendil-works/pi-mcp/oauth"
import type { McpTool } from "@narumitw/rise-contracts"

export type McpTarget = { endpoint: string; token?: string; oauth?: boolean }
export type McpRecover = (
  rejected: string,
  status: 401 | 403,
  retry: boolean,
  requestedScope?: string,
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
export class McpCatalogLimit extends Error {}
const maxRequests = 8

type Attempt = {
  live(): boolean
  markDispatched(): void
  abortSignal?: AbortSignal
}

function describe({ name, description, annotations }: Tool): McpTool {
  const { readOnlyHint: read, destructiveHint: destructive } = annotations ?? {}
  const hint =
    read === true && (destructive === false || destructive === undefined)
      ? "read"
      : destructive === true && (read === false || read === undefined)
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
  attempt?: Attempt,
) {
  const abort = attempt?.abortSignal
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
      const safe = [
        "initialize",
        "notifications/initialized",
        "server/discover",
        "tools/list",
      ].includes(method)
      for (;;) {
        if (
          ++requests > maxRequests ||
          String(url) !== new URL(target.endpoint).href ||
          !(await permitted())
        )
          throw new Error("MCP request unavailable")
        signal.throwIfAborted()
        const headers = new Headers(init?.headers)
        if (token) headers.set("Authorization", `Bearer ${token}`)
        if (attempt && !attempt.live()) throw new Error("Script ended")
        if (method === "tools/call") {
          if (called) throw new McpOutcomeUnknown()
          // Persist before fetch so an interrupted response cannot imply safe retry.
          attempt?.markDispatched()
          called = true
        }
        const response = await fetch(url, {
          ...init,
          headers,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
        })
        const { status } = response
        if ((status !== 401 && status !== 403) || init?.method === "DELETE") return response
        const header = response.headers.get("WWW-Authenticate") ?? ""
        const challenge = parseWwwAuthenticate(header)
        await response.body?.cancel()
        if (token && target.oauth && recover && !signal.aborted) {
          if (status === 403 && challenge.error === "insufficient_scope") {
            // The grant may already need consent. Recovery rechecks ownership
            // and revisions without authorizing any more requests.
            if (!attempt || attempt.live()) await recover(token, status, false, challenge.scope)
          } else if (status === 401 && (await permitted())) {
            const retry = safe && !refreshed
            const next = await recover(token, status, retry)
            if (retry && next) {
              token = next
              refreshed = true
              continue
            }
          }
        }
        throw new McpChallenge(header, status)
      }
    },
  })
  try {
    await client.connect(transport)
    const tools = await client.listTools({ signal })
    // A successful probe must leave room to call a tool and close a server session.
    if (tools.length > 256 || requests + 1 + Number(!!transport.sessionId) > maxRequests)
      throw new McpCatalogLimit()
    if (
      new Set(tools.map((tool) => tool.name)).size !== tools.length ||
      tools.some(
        ({ name, description }) =>
          !/^[a-zA-Z0-9_.-]{1,128}$/.test(name) ||
          (description !== undefined && typeof description !== "string"),
      )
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
  attempt: Attempt,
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
      const blocks = result.content.filter((block) => block.type === "text")
      if (blocks.some((block) => typeof block.text !== "string"))
        throw new Error("Invalid MCP text")
      const text = blocks.map((block) => block.text).join("\n")
      if (text) return text
      if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent)
      if (result.content.some((block) => block.type !== "text"))
        throw new Error("MCP result is not text")
      return ""
    },
    recover,
    attempt,
  )
}
