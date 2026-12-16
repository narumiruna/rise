import { defineTool } from "@earendil-works/pi-durable"
import { type FileTool, fileTools } from "@narumitw/rise-contracts"
import type { Snapshot } from "./models"

export type ToolJob = {
  chatId: number
  updateId: number
  model: Snapshot
  current: () => boolean
}

const pathLimit = 512
const queryLimit = 256
const path = { type: "string", minLength: 1, maxLength: pathLimit }
const fileBytes = 64 * 1024
const definitions = {
  read: {
    description: "Read a UTF-8 text file (up to 64 KiB).",
    properties: { path },
  },
  grep: {
    description: "Search recursively for literal text. Use '.' for the workspace root.",
    properties: { path, query: { type: "string", minLength: 1, maxLength: queryLimit } },
  },
  write: {
    description:
      "Create a new UTF-8 text file (up to 64 KiB). The parent directory must exist. Never overwrites.",
    properties: { path, content: { type: "string", maxLength: fileBytes } },
  },
}

// Check before Pi coerces non-string arguments. The schema also rejects extra fields.
function prepare(tool: FileTool, args: unknown) {
  if (!args || typeof args !== "object") throw new Error("Expected file arguments")
  const { path, query, content } = args as Record<string, unknown>
  if (
    typeof path !== "string" ||
    path.length > pathLimit ||
    /[\\\0]/.test(path) ||
    (!(tool === "grep" && path === ".") &&
      path.split("/").some((part) => !part || part.startsWith(".")))
  )
    throw new Error("Use a relative workspace path without hidden files or directories")
  if (tool === "grep" && (typeof query !== "string" || !query || query.length > queryLimit))
    throw new Error(`Expected a literal query of 1 to ${queryLimit} characters`)
  if (
    tool === "write" &&
    (typeof content !== "string" ||
      content.length > fileBytes ||
      new TextEncoder().encode(content).byteLength > fileBytes)
  )
    throw new Error("Expected text of at most 64 KiB")
  return args
}

export function workspaceTools(env: Env, active: () => ToolJob | undefined) {
  return fileTools.map((name) => {
    const { description, properties } = definitions[name]
    return defineTool({
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
      prepareArguments: (args) => prepare(name, args),
      replay: name === "write" ? "unsafe" : "safe",
      async execute(args, api) {
        const job = active()
        const grant = job?.model.grants?.find((g) => g.chatId === job.chatId && g.tool === name)
        if (!job || !grant || !job.current()) throw new Error("Tool unavailable")
        const { chatId, updateId, model } = job
        const result = await env.BROKER.getByName("tools")
          .run({
            chatId,
            updateId,
            // Pi persists its task ID before execution. Model-supplied call IDs can repeat.
            callId: String(api.taskId),
            tool: name,
            pool: grant.pool,
            args,
            model,
          })
          .catch(() => ({ ok: false, output: "Tool outcome unknown. Do not retry." }))
        if (!job.current()) throw new Error("Tool cancelled")
        return { isError: !result.ok, output: [{ type: "text", text: result.output }] }
      },
    })
  })
}
