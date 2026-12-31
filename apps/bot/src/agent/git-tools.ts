import { Buffer } from "node:buffer"
import type { ToolRegistration, ToolTaskInput } from "@earendil-works/pi-durable"
import { type CloneRequest, check, cloneRequest, localGit, validPart } from "./git-client"
import type { McpJob } from "./mcp"
import { directoryFor, pageBytes, type Repositories, workspacePath } from "./repositories"

export type GitScope = {
  text: string
  analysis?: string
  permitted(): Promise<boolean>
  active(): boolean
  inspected(): boolean
  recordInspection(): void
  reserve(request: CloneRequest, taskId: number, callId: string): void
  reservation(taskId: number): string | undefined
  finishScript(taskId: number, success: boolean): void
}

const descriptions = {
  git_clone:
    "Queue a public GitHub HTTPS URL explicitly provided in this message. Depth 1, default branch. dir defaults to /workspace/<repo>. Wait for the background job; do not read the new files yet.",
  git_status:
    "Local changes as JSON. Lists all untracked paths, even those matching .gitignore. Pass nextOffset as offset for the next page.",
  git_diff:
    "Local text changes to tracked files against HEAD. Optionally select one repository-relative file with path.",
  git_log: "Return the shallow local tip's short commit ID and title as JSON.",
  git_branch: "List the current and local branches as JSON. Does not change branches.",
}

type Input = { dir: string; url: string; path?: string; offset?: number }

function hasBom(bytes: Uint8Array) {
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
}

async function query(repos: Repositories, directory: string, name: string, input: Input) {
  const { workspace } = repos
  check(/^\/workspace\/[a-z0-9._-]{1,100}$/i.test(input.dir))
  const dir = workspacePath(directory, input.dir)
  const repo = repos.get(dir)
  check(repo)
  const git = localGit(workspace, dir)
  const ref = "HEAD"
  check((await git.revParse({ dir, ref })) === repo.head)
  if (name === "git_branch")
    return JSON.stringify({
      current: await git.currentBranch({ dir }),
      branches: await git.branchList({ dir }),
    })
  if (name === "git_log") {
    const [tip] = await git.log({ dir, depth: 1 })
    const title = tip.message.split("\n", 1)[0].slice(0, 200)
    return JSON.stringify({ shallow: true, commits: [{ oid: tip.oid.slice(0, 8), title }] })
  }
  const changes = await git.status({ dir })
  if (name === "git_status") {
    const offset = input.offset ?? 0
    let n = 32
    for (;;) {
      const files = changes.slice(offset, offset + n)
      const end = offset + files.length
      const page = JSON.stringify({
        clean: !changes.length,
        files,
        nextOffset: end < changes.length ? end : undefined,
      })
      if (Buffer.byteLength(page) <= pageBytes) return page
      check(n > 1)
      n = Math.floor(n / 2)
    }
  }
  const { path } = input
  if (path !== undefined) check(path.split("/").every(validPart))
  const paths = changes
    .filter((file) => file.worktree !== "?" && (path === undefined || file.path === path))
    .map((file) => file.path)
  if (!paths.length) return "No tracked changes."
  // Computer builds a complete patch in memory. Bound its input as well as its output.
  const limit = "Diff too large or binary. Use git_status and choose a smaller text file."
  let remaining = 2 * pageBytes
  let lines = 2048
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const bomChanges: string[] = []
  for (const file of paths) {
    const p = `${dir}/${file}`
    const { bytes } = await git.catFile({ dir, oid: repo.head, filepath: file })
    const size = (await workspace.fs.lstat(p)).size
    remaining -= bytes.length + size
    if (remaining < 0) return limit
    const content = workspace.provider().readFileSync(p)
    check(typeof content !== "string")
    // Computer removes the BOM when decoding both sides of a patch.
    const before = hasBom(bytes)
    if (before !== hasBom(content))
      bomChanges.push(`UTF-8 BOM ${before ? "removed" : "added"}: ${JSON.stringify(file)}`)
    for (const data of [bytes, content]) {
      if (data.includes(0)) return limit
      try {
        const text = decoder.decode(data)
        for (const char of text) if (char === "\n" && --lines < 0) return limit
      } catch {
        return limit
      }
    }
  }
  const patch = await git.diff({ dir, paths })
  const diff = [...bomChanges, patch].filter(Boolean).join("\n")
  return diff && Buffer.byteLength(diff) <= pageBytes ? diff : limit
}

export function gitTools(
  repos: Repositories,
  current: () => McpJob | undefined,
): ToolRegistration[] {
  // Each local client can load the entire pack. Do not hold multiple packs
  // when a script issues concurrent queries with Promise.all().
  let pending = Promise.resolve()
  return Object.entries(descriptions).map(
    ([name, description]): ToolRegistration => ({
      name,
      description,
      callers: ["tools"],
      replay: "unsafe",
      outputLimits: { maxBytes: pageBytes, maxLines: pageBytes },
      parameters: {
        type: "object",
        properties: {
          dir: { type: "string", description: "Repository root: /workspace/<name>" },
          ...(name === "git_clone" && {
            url: { type: "string" },
            depth: { type: "integer", enum: [1] },
          }),
          ...(name === "git_status" && { offset: { type: "integer", minimum: 0 } }),
          ...(name === "git_diff" && { path: { type: "string" } }),
        },
        required: [name === "git_clone" ? "url" : "dir"],
        additionalProperties: false,
      },
      async execute(args, api, context) {
        const job = current()
        const script = job?.script
        if (!job?.git || !script) throw new Error("Git unavailable")
        const parent = await api.commit(async (tx) => {
          const input = (await tx.task(api.taskId))?.input as ToolTaskInput | undefined
          return input?.kind === "nested" ? input.parent : undefined
        }, context)
        const live = () =>
          current() === job &&
          job.script === script &&
          script.taskId === parent &&
          script.live() &&
          !context.abortSignal?.aborted
        const input = args as Input
        const directory = directoryFor(job.destination)
        const previous = pending
        const turn = Promise.withResolvers<void>()
        pending = turn.promise
        try {
          await previous
          if (!live() || !(await job.git.permitted()) || !live())
            return {
              isError: true,
              output: [{ type: "text", text: "Git unavailable for this request." }],
            }
          let text: string
          if (name === "git_clone") {
            check(!job.git.analysis)
            const request = cloneRequest(job.git.text, input.url, input.dir)
            repos.available(directory, request.dir)
            job.git.reserve(request, script.taskId, api.callId)
            text = JSON.stringify({ status: "queued", dir: request.dir })
          } else {
            check(!job.git.analysis || input.dir === job.git.analysis)
            text = await query(repos, directory, name, input)
            check(live() && (await job.git.permitted()) && live())
            if (job.git.analysis) job.git.recordInspection()
          }
          return { output: [{ type: "text", text }] }
        } catch {
          context.abortSignal?.throwIfAborted()
          const text =
            name === "git_clone"
              ? "Use one public GitHub HTTPS URL from this message and a new /workspace/<name> directory."
              : "Git query unavailable in this repository."
          return { isError: true, output: [{ type: "text", text }] }
        } finally {
          turn.resolve()
        }
      },
    }),
  )
}
