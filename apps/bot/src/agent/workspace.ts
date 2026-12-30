import { Workspace } from "@cloudflare/computer"
import {
  type CreatePiToolsOptions,
  type CreatePiToolsResult,
  createPiTools,
} from "@cloudflare/computer/tools/pi-ai"
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { copyJson } from "@earendil-works/chord/json"
import {
  type Conversation,
  defineDoc,
  defineDocFamily,
  hook,
  type JsonObject,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable"
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode"

const owner = defineDoc<{ destination?: string }>({
  kind: "rise.workspace.owner",
  version: 1,
  scope: "session",
  initial: () => ({}),
  checkpointWhen: () => true,
})
const saved = defineDocFamily<{ values: JsonObject }, null>({
  kind: "rise.workspace.store",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ values: {} }),
  checkpointWhen: () => true,
})

// Pi keeps store() across resets. The owner and both sides of a swap must
// commit together, independently of the queue's agent-destination marker.
export async function selectStore(root: Conversation, destination: string) {
  await root.commit(async (tx) => {
    const active = await tx.doc(owner)
    if (active.destination === destination) return
    const store = await tx.doc(CodemodeStoreDoc, root.id)
    if (Object.keys(store.values).length) {
      // Never attribute unmarked data to the first account after an upgrade.
      const previous = await tx.doc(saved, active.destination ?? "unclaimed", null)
      previous.values = copyJson(store.values) as JsonObject
    }
    const next = await tx.doc(saved, destination, null)
    store.values = copyJson(next.values) as JsonObject
    next.values = {}
    active.destination = destination
  }, context)
}

const names = new Set(["read", "write", "edit", "ls", "find", "grep"])
const root = "/workspace"
const maxBytes = 32 * 1024
const limits = { root, read: { maxBytes }, write: { maxBytes }, edit: { maxBytes } }

export type WorkspaceJob = {
  destination: string
  permitted: () => Promise<boolean>
}

// confineWorkspace checks lstat on each path segment below root. Map the
// paths on the filesystem side so file contents and diffs stay untouched.
function scopedTools(workspace: Workspace, destination: string) {
  const fs = workspace.fs
  const directory = `/rise-${encodeURIComponent(destination)}`
  function physical(path: string) {
    if (path.length > 512 || (path !== root && !path.startsWith(`${root}/`)))
      throw new Error("Invalid path")
    return directory + path.slice(root.length)
  }
  function visible<T extends { path: string }>(entry: T) {
    if (entry.path !== directory && !entry.path.startsWith(`${directory}/`))
      throw new Error("Invalid result")
    return { ...entry, path: root + entry.path.slice(directory.length) }
  }
  const files: CreatePiToolsOptions["workspace"]["fs"] & Pick<typeof fs, "lstat"> = {
    lstat: (path) => fs.lstat(physical(path)),
    stat: (path) => fs.stat(physical(path)),
    readFile: (path, options) => fs.readFile(physical(path), options ?? {}),
    readdir: (path, options) => fs.readdir(physical(path), options),
    mkdir: (path, options) => fs.mkdir(physical(path), options),
    writeFile(path, content, options) {
      // edit.maxBytes checks the input file, not its replacement.
      if (content.byteLength > maxBytes) throw new Error("File too large")
      return fs.writeFile(physical(path), content, options)
    },
    async rm() {
      throw new Error("Deletion is unavailable")
    },
    async find(path, pattern, options) {
      return (await fs.find(physical(path), pattern, options)).map(visible)
    },
    async grep(pattern, path, options) {
      if (options?.regex) throw new Error("Use literal search")
      return (await fs.grep(pattern, physical(path), options)).map(visible)
    },
  }
  const tools = createPiTools({ workspace: { fs: files }, ...limits })
  return { destination, directory, execute: tools.execute }
}

// Pi truncates text after serialization, which would break a JSON page.
// Ask for fewer rows instead. Never retry a write or edit.
async function boundedResult(
  execute: CreatePiToolsResult["execute"],
  name: string,
  id: string,
  input: JsonObject,
  abortSignal?: AbortSignal,
) {
  const mutating = name === "write" || name === "edit"
  let args = name === "grep" ? { limit: 32, ...input } : input
  for (;;) {
    abortSignal?.throwIfAborted()
    const result = await execute({ name, id, arguments: args }, { abortSignal })
    if (result.isError) return
    const bytes = result.content.reduce(
      (total, item) =>
        total + (item.type === "text" ? new TextEncoder().encode(item.text).length : Infinity),
      0,
    )
    if (bytes <= maxBytes) return { output: result.content }
    if (mutating)
      return {
        output: [
          { type: "text" as const, text: `${name} succeeded; result too large to display.` },
        ],
      }
    const defaultLimit = name === "read" ? 2000 : 200
    const count = Math.min(
      typeof args.limit === "number" ? args.limit : defaultLimit,
      name === "read" ? 2000 : 1000,
    )
    if (count <= 1 || !Number.isFinite(bytes)) return
    args = { ...args, limit: Math.floor(count / 2) }
  }
}

export function workspaceExtension(
  storage: DurableObjectStorage,
  current: () => WorkspaceJob | undefined,
) {
  const workspace = new Workspace({ storage })
  const declarations = createPiTools({ workspace, ...limits }).tools.filter(({ name }) =>
    names.has(name),
  )
  for (const tool of declarations) {
    if (tool.name === "read")
      tool.description =
        "Read a workspace text file, up to 2000 lines or 32 KiB. Use the returned continuation to read more."
    if (tool.name === "grep") {
      tool.description =
        "Search workspace files for literal text. Return at most 32 matches per page."
      const fields = tool.parameters.properties
      if (fields) {
        delete fields.regex
        fields.query = { type: "string", description: "Literal text to search for." }
        fields.limit = { type: "integer", minimum: 1, maximum: 32 }
      }
    }
  }
  let cached: ReturnType<typeof scopedTools> | undefined
  const tools = declarations.map(
    ({ name, description, parameters }): ToolRegistration => ({
      name,
      description,
      parameters,
      callers: ["tools"],
      replay: "unsafe",
      outputLimits: { maxBytes, maxLines: maxBytes },
      async execute(args, api, { abortSignal }) {
        const job = current()
        if (!job || !(await job.permitted()) || job !== current()) throw new Error("Access denied")
        abortSignal?.throwIfAborted()
        if (cached?.destination !== job.destination)
          cached = scopedTools(workspace, job.destination)
        const { directory, execute } = cached
        const input = args as JsonObject
        const { path } = input
        if (typeof path === "string" && (path.length > 512 || path.split("/").includes("..")))
          throw new Error("Use a path under /workspace")
        // Limit matches before the search constructs or serializes a page.
        if (name === "grep" && typeof input.limit === "number" && input.limit > 32)
          throw new Error("Request up to 32 matches per page")
        try {
          await workspace.fs.mkdir(directory, { recursive: true })
          if (!(await workspace.fs.lstat(directory)).isDirectory) throw new Error()
          const result = await boundedResult(execute, name, api.callId, input, abortSignal)
          if (result) return result
        } catch {
          abortSignal?.throwIfAborted()
        }
        // The filesystem's raw errors can contain physical paths.
        return { isError: true, output: [{ type: "text", text: `${name} failed in /workspace` }] }
      },
    }),
  )
  // Pi validates before execute(). Its default error includes the full
  // arguments, which may be text just read from a file.
  const validation = hook(ToolTask, {
    afterTool(call, result) {
      if (!call.parent || !result.diagnostics?.some((d) => d.code === "invalid_arguments")) return
      const tool = declarations.find((t) => t.name === call.name)
      if (!tool) return
      const missing = tool.parameters.required?.filter((key) => !Object.hasOwn(call.arguments, key))
      const hint = missing?.length ? `missing ${missing.join(", ")}` : `see api("${tool.name}")`
      return {
        isError: true,
        diagnostics: [
          {
            severity: "error",
            code: "invalid_arguments",
            message: `Invalid ${tool.name} arguments: ${hint}`,
          },
        ],
      }
    },
  })
  return { name: "workspace", tools, hooks: [validation] }
}
