import { Buffer } from "node:buffer"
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
  type JsonObject,
  type ToolRegistration,
} from "@earendil-works/pi-durable"
import { CodemodeStoreDoc } from "@earendil-works/pi-durable/codemode"
import type { GitScope } from "./git-tools"
import { directoryFor, pageBytes as maxBytes, type Repositories } from "./repositories"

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
const largeSearchPage = "Search page exceeds 32 KiB"
const limits = {
  root,
  // Use the SDK's original-byte line check too. Otherwise decoding a BOM
  // can hide overflow when the reader keeps only maxBytes + 1 bytes.
  read: { maxBytes, lineTruncation: { bytes: maxBytes } },
  write: { maxBytes },
  edit: { maxBytes },
}

export type WorkspaceJob = {
  destination: string
  git?: GitScope
  permitted: () => Promise<boolean>
}

// confineWorkspace checks lstat on each path segment below root. Map the
// paths on the filesystem side so file contents and diffs stay untouched.
function scopedTools(repos: Repositories, destination: string, analysis?: string) {
  const fs = repos.workspace.fs
  const directory = directoryFor(destination)
  function physical(path: string) {
    if (analysis && path !== analysis && !path.startsWith(`${analysis}/`))
      throw new Error("Outside repository")
    return repos.filePath(directory, path)
  }
  function visible<T extends { path: string }>(entry: T) {
    if (entry.path !== directory && !entry.path.startsWith(`${directory}/`))
      throw new Error("Invalid result")
    return { ...entry, path: root + entry.path.slice(directory.length) }
  }
  const files: CreatePiToolsOptions["workspace"]["fs"] & Pick<typeof fs, "lstat"> = {
    lstat: (path) => fs.lstat(path === root ? directory : physical(path)),
    stat: (path) => fs.stat(physical(path)),
    async readFile(path, options) {
      const full = physical(path)
      // The editor requests the whole original, unlike paged reads. Validate
      // the bytes it will edit before the SDK can replace invalid sequences.
      if (!options && repos.get(`${directory}/${path.split("/")[2]}`)) {
        if ((await fs.lstat(full)).size > maxBytes) throw new Error("File too large")
        const data = await new Response(await fs.readFile(full)).arrayBuffer()
        if (new Uint8Array(data).includes(0)) throw new Error("Binary file")
        new TextDecoder("utf-8", { fatal: true }).decode(data)
        return new Blob([data]).stream()
      }
      return fs.readFile(full, options ?? {})
    },
    async readdir(path, options) {
      const dir = physical(path)
      if (!repos.get(dir)) return fs.readdir(dir, options)
      const { offset = 0, limit = Infinity } = options ?? {}
      return (await fs.readdir(dir))
        .filter((entry) => entry.name !== ".git")
        .slice(offset, offset + limit)
    },
    mkdir(path, options) {
      if (analysis) throw new Error("Read only")
      return repos.mkdir(directory, path, options)
    },
    writeFile(path, content, options) {
      // edit.maxBytes checks the input file, not its replacement.
      if (analysis) throw new Error("Read only")
      return repos.write(directory, path, content, options)
    },
    async rm() {
      throw new Error("Deletion is unavailable")
    },
    async find(path, pattern, options) {
      const dir = physical(path)
      const exclude = repos.exclusions(dir, directory, (options as { exclude?: string[] })?.exclude)
      return (await fs.find(dir, pattern, { ...options, exclude })).map(visible)
    },
    async grep(pattern, path, options) {
      if (options?.regex) throw new Error("Use literal search")
      const dir = physical(path)
      const exclude = repos.exclusions(dir, directory, options?.exclude)
      // Computer collects complete lines before returning. A single match can
      // hold an 8 MiB file. Collect at most two matches before checking sizes.
      const total = options?.limit ?? 33
      const matches: Awaited<ReturnType<typeof fs.grep>> = []
      let budget = maxBytes
      while (matches.length < total) {
        const limit = Math.min(2, total - matches.length)
        const offset = (options?.offset ?? 0) + matches.length
        const batch = await fs.grep(pattern, dir, { ...options, exclude, offset, limit })
        for (const match of batch) {
          // The last row is only a lookahead for nextOffset.
          if (matches.length === total - 1)
            return [...matches, visible({ ...match, text: "", context: undefined })]
          budget -= Buffer.byteLength(match.text)
          for (const line of match.context ?? []) budget -= Buffer.byteLength(line.text)
          if (budget < 0) throw new Error(matches.length ? largeSearchPage : "Match exceeds 32 KiB")
          // Detach short slices from the SDK's potentially large input strings.
          matches.push(structuredClone(visible(match)))
        }
        if (batch.length < limit) break
      }
      return matches
    },
  }
  const tools = createPiTools({ workspace: { fs: files }, ...limits })
  return { destination, directory, analysis, execute: tools.execute }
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
    const retrySearch =
      name === "grep" &&
      result.isError &&
      result.content.some((item) => item.type === "text" && item.text === largeSearchPage)
    if (result.isError && !retrySearch) return
    const bytes = retrySearch
      ? maxBytes + 1
      : result.content.reduce(
          (total, item) => total + (item.type === "text" ? Buffer.byteLength(item.text) : Infinity),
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

export function workspaceTools(repos: Repositories, current: () => WorkspaceJob | undefined) {
  const { workspace } = repos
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
  let pendingSearch = Promise.resolve()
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
        const analysis = job.git?.analysis
        if (analysis && (name === "write" || name === "edit")) throw new Error("Read only")
        if (cached?.destination !== job.destination || cached.analysis !== analysis)
          cached = scopedTools(repos, job.destination, analysis)
        const { directory, execute } = cached
        const input = args as JsonObject
        const { path } = input
        if (typeof path === "string" && (path.length > 512 || path.split("/").includes("..")))
          throw new Error("Use a path under /workspace")
        // Limit matches before the search constructs or serializes a page.
        if (name === "grep" && typeof input.limit === "number" && input.limit > 32)
          throw new Error("Request up to 32 matches per page")
        const turn = name === "grep" ? Promise.withResolvers<void>() : undefined
        try {
          if (turn) {
            const previous = pendingSearch
            pendingSearch = turn.promise
            await previous
            abortSignal?.throwIfAborted()
            if (job !== current() || !(await job.permitted()) || job !== current())
              throw new Error()
          }
          if (!analysis) await workspace.fs.mkdir(directory, { recursive: true })
          if (!(await workspace.fs.lstat(directory)).isDirectory) throw new Error()
          const result = await boundedResult(execute, name, api.callId, input, abortSignal)
          if (result) {
            if (job.git?.analysis) job.git.recordInspection()
            return result
          }
        } catch {
          abortSignal?.throwIfAborted()
        } finally {
          turn?.resolve()
        }
        // The filesystem's raw errors can contain physical paths.
        const hint =
          name === "grep"
            ? ". Reduce context or select shorter lines."
            : name === "read" || name === "edit"
              ? ". Use UTF-8 text with lines shorter than 32 KiB."
              : ""
        return {
          isError: true,
          output: [{ type: "text", text: `${name} failed in /workspace${hint}` }],
        }
      },
    }),
  )
  return tools
}
