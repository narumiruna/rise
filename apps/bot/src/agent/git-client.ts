import { Buffer } from "node:buffer"
import type { Workspace } from "@cloudflare/computer"
import { createGitClient, type GitClient } from "@cloudflare/computer/git"
import { checkPack, packLimits } from "./git-pack"

export const fileLimit = 4096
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
  let remaining = packLimits.bytes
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
    // Count actual bytes without allocating the full download budget up front.
    let size = 0
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          signal.throwIfAborted()
          size += chunk.byteLength
          remaining -= chunk.byteLength
          check(remaining >= 0 && (!list || size <= 2 * MiB))
          controller.enqueue(chunk)
        },
      }),
    )
    // The Git packet reader can stop before EOF. Check the complete response
    // before handing it any packets, including when Content-Length is absent.
    const data = await new Response(body).arrayBuffer()
    return new Response(data, { headers: { "Content-Type": type } })
  }
}

// Check the entire checkout before the SDK schedules parallel writes. A single
// packed blob or tree can occur many times in the working directory.
async function inspectTree(client: GitClient, dir: string, target: string, signal: AbortSignal) {
  const head = await client.revParse({ dir, ref: "refs/remotes/origin/HEAD" })
  const files = new Map<string, number>()
  const sizes = new Map<string, number>()
  let bytes = 0
  let entries = 0
  async function visit(ref: string, prefix: string) {
    for (const entry of await client.lsTree({ dir, ref })) {
      signal.throwIfAborted()
      const path = prefix + entry.path
      check(++entries <= 8192 && validPart(entry.path) && target.length + 1 + path.length <= 512)
      if (entry.mode === "040000") {
        await visit(entry.oid, `${path}/`)
      } else {
        check(entry.mode === "100644" || entry.mode === "100755")
        check(!files.has(path) && files.size < fileLimit)
        const size =
          sizes.get(entry.oid) ?? (await client.catFile({ dir, oid: entry.oid })).bytes.length
        sizes.set(entry.oid, size)
        bytes += size
        check(size <= packLimits.objectBytes && bytes <= packLimits.expandedBytes)
        files.set(path, size)
      }
    }
  }
  await visit(head, "")
  return { head, files, bytes }
}

// Computer 0.11.6 matches path prefixes in both directions: selecting "a"
// also checks out every "a-..." file. Select the longest name in each
// prefix chain and count the shorter files that come with it.
function* batches(files: Map<string, number>) {
  const names = [...files.keys()].sort()
  const maxBytes = 8 * MiB
  let paths: string[] = []
  let bytes = 0
  let count = 0
  for (let i = 0; i < names.length; ) {
    const start = i
    let size = 0
    do {
      size += files.get(names[i++]) ?? 0
    } while (names[i]?.startsWith(names[i - 1]))
    const length = i - start
    check(size <= maxBytes && length <= 512)
    if (bytes + size > maxBytes || count + length > 512) {
      yield paths
      paths = []
      bytes = count = 0
    }
    paths.push(names[i - 1])
    count += length
    bytes += size
  }
  if (paths.length) yield paths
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
          return fs.lstatSync(path(p))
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
          check(metadata || tree?.files.get(relative) === size)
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
        },
      },
    }),
  })({ ws })
  return {
    client,
    get bytes() {
      return bytes
    },
    async inspect() {
      check(download)
      tree = await inspectTree(client, dir, download.request.dir, download.signal)
      check(bytes + tree.bytes <= download.capacity)
      return tree
    },
  }
}

export function localGit(ws: Workspace, dir: string) {
  return scopedClient(ws, dir).client
}

export async function checkout(ws: Workspace, dir: string, download: Download): Promise<Checkout> {
  const repo = scopedClient(ws, dir, download)
  const { client } = repo
  // Fetch metadata first. Computer writes all selected files in parallel, so
  // validate the tree and check it out in batches, not all at once.
  await client.clone({
    url: download.request.url,
    dir,
    depth: 1,
    singleBranch: true,
    noTags: true,
    paths: [],
  })
  const tree = await repo.inspect()
  for (const paths of batches(tree.files)) {
    check(await download.permitted())
    download.signal.throwIfAborted()
    await client.checkout({ dir, ref: "HEAD", paths })
  }
  const branch = await client.currentBranch({ dir })
  const files = await client.lsFiles({ dir })
  check(branch && tree.head === (await client.revParse({ dir, ref: "HEAD" })))
  check(tree.files.size === files.length && files.every((p) => tree.files.has(p)))
  check((await client.status({ dir })).length === 0)
  return { ...download.request, head: tree.head, branch, files: files.length, bytes: repo.bytes }
}
