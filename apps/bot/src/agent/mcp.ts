import type { ToolRegistration, ToolTaskInput } from "@earendil-works/pi-durable"
import {
  McpCatalogLimit,
  McpOutcomeUnknown,
  type McpRecover,
  type McpTarget,
  runMcp,
} from "../mcp-client"
import type { CloneRequest } from "./git-client"
import type { WorkspaceJob } from "./workspace"

export type McpJob = WorkspaceJob & {
  script?: { taskId: number; live(): boolean; clone?: CloneRequest }
  markDispatched(): void
  authorizeMcp(server: string, live: () => boolean): Promise<McpTarget | undefined>
  recoverMcp(server: string, ...args: Parameters<McpRecover>): ReturnType<McpRecover>
}

export function mcpTools(current: () => McpJob | undefined): ToolRegistration[] {
  const server = { type: "string", description: "An authorized MCP server ID." }
  const maxBytes = 32 * 1024
  return ["mcp_list", "mcp_call"].map(
    (name): ToolRegistration => ({
      name,
      callers: ["tools"],
      replay: "unsafe",
      description:
        name === "mcp_list"
          ? "List current MCP tools on a server as JSON with name, description and inputSchema."
          : "Call a listed MCP tool. Sends arguments to the remote server. Returns text or JSON. Never repeat an uncertain operation.",
      parameters: {
        type: "object",
        properties:
          name === "mcp_list"
            ? { server }
            : {
                server,
                name: { type: "string", description: "Tool name from mcp_list." },
                arguments: { type: "object", additionalProperties: true },
              },
        required: name === "mcp_list" ? ["server"] : ["server", "name"],
        additionalProperties: false,
      },
      outputLimits: { maxBytes, maxLines: maxBytes },
      async execute(args, api, context) {
        const { abortSignal } = context
        const job = current()
        const script = job?.script
        if (!job || !script || job.git?.analysis) throw new Error("Access denied")
        const parent = await api.commit(async (tx) => {
          const task = (await tx.task(api.taskId))?.input as ToolTaskInput | undefined
          return task?.kind === "nested" ? task.parent : undefined
        }, context)
        const live = () =>
          current() === job && job.script === script && script.taskId === parent && script.live()
        const permitted = async () => live() && (await job.permitted()) && live()
        const input = args as { server: string; name: string; arguments?: Record<string, unknown> }
        try {
          if (!(await permitted())) throw new Error()
          const target = await job.authorizeMcp(input.server, live)
          if (!target) throw new Error()
          const call =
            name === "mcp_call" ? { name: input.name, arguments: input.arguments } : undefined
          const text = await runMcp(
            target,
            permitted,
            call,
            (...args) => job.recoverMcp(input.server, ...args),
            { live, markDispatched: job.markDispatched, abortSignal },
          )
          if (!(await permitted())) throw new Error()
          if (new TextEncoder().encode(text).byteLength > maxBytes)
            return { isError: true, output: [{ type: "text", text: "MCP result exceeds 32 KiB" }] }
          return { output: [{ type: "text", text }] }
        } catch (error) {
          abortSignal?.throwIfAborted()
          // Never pass HTTP errors, response bodies or credentials to a script.
          const text =
            error instanceof McpOutcomeUnknown
              ? "MCP outcome unknown. Do not repeat the call."
              : error instanceof McpCatalogLimit
                ? "MCP catalog exceeds the tool or request limit"
                : "MCP operation unavailable"
          return { isError: true, output: [{ type: "text", text }] }
        }
      },
    }),
  )
}
