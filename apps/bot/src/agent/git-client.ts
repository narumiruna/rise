import { Buffer } from "node:buffer"
import type { Workspace } from "@cloudflare/computer"
import { createGitClient, type GitClient } from "@cloudflare/computer/git"
import { checkPack } from "./git-pack"

export const fileLimit = 512
const MiB = 1024 * 1024

export type CloneRequest = { url: string; dir: string }
export type Checkout = CloneRequest & { head: string; branch: string; files: number; bytes: number }

type Download = {
  request: CloneRequest
  signal: AbortSignal
  permitted: () => Promise<boolean>
  capacity: number
}

export function check(value: unknown): asserts value {
  if (!value) throw new Error("Git operation unavailable")
}

export function validPart(part: string) {
  return (
    part &&
    part !== "." &&
    // The Git index rejects "../" even as a suffix, and its walker treats
    // drive-prefixed names as roots. Reject these at checkout and on writes.
    !part.endsWith("..") &&
    !/^[a-z]:/i.test(part) &&
    !/^\.git$/i.test(part) &&
    !/[/\\\p{Cc}\p{Cs}\uFFFD]/u.test(part)
  )
}

export function cloneRequest(text: string, url: string, dir?: string): CloneRequest {
  const match =
    /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100}?)(?:\.git)?$/i.exec(url)
  check(match && validPart(match[2]))
  const repo = `https://github.com/${match[1]}/${match[2]}`
  const explicit =
    /(?:^|[\s(<「『（：:、`"'])((?:https:\/\/github\.com\/)[a-z0-9-]+\/[a-z0-9._-]+)(?=$|[\s)>」』），。、？！,!`"'])/gi
  check(
    Array.from(text.matchAll(explicit)).some(
      ([, link]) => link.toLowerCase().replace(/\.git$/, "") === repo.toLowerCase(),
    ),
  )
  const target = dir ?? `/workspace/${match[2]}`
  check(/^\/workspace\/[a-z0-9._-]{1,100}$/i.test(target) && validPart(target.slice(11)))
  return { url: `${repo}.git`, dir: target }
}

// Only the two requests made by a single anonymous shallow clone can leave Rise.
function transport(download?: Download): typeof fetch {
  let remaining = 4 * MiB
  let calls = 0
  return async (input, init) => {
    check(download)
    const { request, signal, permitted } = download
    const list = ++calls === 1
    const path = list ? "/info/refs?service=git-upload-pack" : "/git-upload-pack"
    const method = list ? "GET" : "POST"
    check(calls <= 2 && input === request.url + path && init?.method === method)
    check(await permitted())
    signal.throwIfAborted()
    const response = await fetch(input, {
      method,
      redirect: "error",
      signal,
      ...(list
        ? {}
        : {
            body: init.body,
            headers: {
              "Content-Type": "application/x-git-upload-pack-request",
              Accept: "application/x-git-upload-pack-result",
            },
          }),
    })
    const type = `application/x-git-upload-pack-${list ? "advertisement" : "result"}`
    if (
      response.status !== 200 ||
      response.headers.get("content-type")?.split(";")[0] !== type ||
      !response.body
    ) {
      await response.body?.cancel()
      throw new Error("Git server unavailable")
    }
    const reader = response.body.getReader()
    const bytes = new Uint8Array(list ? 512 * 1024 : remaining)
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        check(size + value.length <= bytes.length)
        bytes.set(value, size)
        size += value.length
      }
    } finally {
      await reader.cancel()
    }
    remaining -= size
    return new Response(bytes.subarray(0, size), { headers: { "Content-Type": type } })
  }
}

// Check the entire checkout before the SDK schedules parallel writes. A single
// packed blob or tree can occur many times in the working directory.
async function inspectTree(client: GitClient, dir: string, target: string, signal: AbortSignal) {
  const head = await client.revParse({ dir, ref: "refs/remotes/origin/HEAD" })
  const files = new Set<string>()
  const sizes = new Map<string, number>()
  let bytes = 0
  let entries = 0
  async function visit(ref: string, prefix: string) {
    for (const entry of await client.lsTree({ dir, ref })) {
      signal.throwIfAborted()
      const path = prefix + entry.path
      check(++entries <= 1024 && validPart(entry.path) && target.length + 1 + path.length <= 512)
      if (entry.mode === "040000") {
        await visit(entry.oid, `${path}/`)
      } else {
        check(entry.mode === "100644" || entry.mode === "100755")
        check(!files.has(path) && files.size < fileLimit)
        files.add(path)
        const size =
          sizes.get(entry.oid) ?? (await client.catFile({ dir, oid: entry.oid })).bytes.length
        sizes.set(entry.oid, size)
        bytes += size
        check(size <= MiB && bytes <= 8 * MiB)
      }
    }
  }
  await visit(head, "")
  return { head, files }
}

// The SDK's default VFS is not confined to a single repo. Use its adapter
// seam, not a shell. This root is either new staging or a published checkout.
function scopedClient(ws: Workspace, dir: string, download?: Download) {
  let tree: Awaited<ReturnType<typeof inspectTree>> | undefined
  const sizes = new Map<string, number>()
  let bytes = 0
  function path(p: string) {
    download?.signal.throwIfAborted()
    check(
      p === dir || (p.startsWith(`${dir}/`) && !p.split("/").includes("..") && !p.includes("\\")),
    )
    return p
  }
  const unsupported = async () => {
    throw new Error("Unsupported Git operation")
  }
  const client: GitClient = createGitClient({
    fetch: transport(download),
    adapter: async (fs) => ({
      promises: {
        async stat(p: string) {
          return fs.lstatSync(path(p))
        },
        async lstat(p: string) {
          const stat = fs.lstatSync(path(p))
          // Git compares only whole seconds. Rehash equal-size edits even in the checkout second.
          if (!download && stat.isFile() && !p.startsWith(`${dir}/.git/`)) stat.ctimeMs = 0
          return stat
        },
        async readdir(p: string) {
          return fs.readdirSync(path(p))
        },
        async readFile(p: string, options?: Parameters<typeof fs.readFileSync>[1]) {
          path(p)
          // GitIgnoreManager reads and parses every ancestor's rules per untracked
          // path in parallel. Report all untracked files instead. Git still reads
          // the actual bytes of a tracked .gitignore to hash and diff it.
          if (p.endsWith("/.gitignore") && options === "utf8") return ""
          return fs.readFileSync(p, options)
        },
        readlink: unsupported,
        symlink: unsupported,
        rmdir: unsupported,
        unlink: unsupported,
        async mkdir(p: string) {
          check(download)
          fs.mkdirSync(path(p))
        },
        async writeFile(p: string, data: Buffer | string, options?: { mode?: number }) {
          path(p)
          if (!download && p === `${dir}/.git/index`) return // Ignore stat cache refreshes on queries.
          check(download)
          const relative = p.slice(dir.length + 1)
          const metadata = relative.startsWith(".git/")
          const size = Buffer.byteLength(data)
          check(metadata || (tree?.files.has(relative) && size <= MiB))
          const next = bytes - (sizes.get(p) ?? 0) + size
          check(next <= download.capacity)
          const pack = relative.startsWith(".git/objects/pack/")
          if (pack && p.endsWith(".pack")) {
            check(typeof data !== "string")
            checkPack(data)
          }
          fs.writeFileSync(p, data, options)
          sizes.set(p, size)
          bytes = next
          // Computer 0.11.6 writes the pack before inflating it, then writes
          // its index before checkout. Refuse worktree writes until both pass.
          if (pack && p.endsWith(".idx"))
            tree = await inspectTree(client, dir, download.request.dir, download.signal)
        },
      },
    }),
  })({ ws })
  return { client, inspect: () => ({ tree, bytes }) }
}

export function localGit(ws: Workspace, dir: string) {
  return scopedClient(ws, dir).client
}

export async function checkout(ws: Workspace, dir: string, download: Download): Promise<Checkout> {
  const { client, inspect } = scopedClient(ws, dir, download)
  await client.clone({ url: download.request.url, dir, depth: 1, singleBranch: true, noTags: true })
  const { tree, bytes } = inspect()
  const branch = await client.currentBranch({ dir })
  const files = await client.lsFiles({ dir })
  check(tree && branch && tree.head === (await client.revParse({ dir, ref: "HEAD" })))
  check(tree.files.size === files.length && files.every((p) => tree.files.has(p)))
  check((await client.status({ dir })).length === 0)
  return { ...download.request, head: tree.head, branch, files: files.length, bytes }
}
