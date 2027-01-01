import { Buffer } from "node:buffer"
import { deflateSync } from "node:zlib"
import type { Workspace } from "@cloudflare/computer"
import { createGitClient, type GitClient } from "@cloudflare/computer/git"
import { checkPack, packLimits } from "./git-pack"

export const fileLimit = 8192
const treeEntryLimit = 16_384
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
    // Give the SDK the verified buffer directly. A Response constructed
    // from an ArrayBuffer would copy the entire download again.
    const verified = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(data))
        controller.close()
      },
    })
    return new Response(verified, { headers: { "Content-Type": type } })
  }
}

// Even clone({ paths: [] }) walks the top-level directories. Validate the
// expanded tree when Computer writes the pack index, before that first walk.
async function inspectTree(
  client: GitClient,
  dir: string,
  { request, signal }: Download,
  fullTrees: Set<string>,
  saveTree: (oid: string, content: Buffer) => void,
) {
  const head = await client.revParse({ dir, ref: "refs/remotes/origin/HEAD" })
  const files = new Set<string>()
  const blobs = new Map<string, { size: number; paths: { path: string; mode: number }[] }>()
  let bytes = 0
  let entries = 0
  async function visit(ref: string, prefix: string) {
    // A small subtree can have a large delta base. Save a standard loose
    // tree once so both checkout and future status walks skip that base.
    if (prefix && !fullTrees.has(ref)) {
      check(/^[0-9a-f]{40}$/.test(ref))
      const object = await client.catFile({ dir, oid: ref })
      check(object.type === "tree")
      const header = Buffer.from(`tree ${object.bytes.length}\0`)
      saveTree(ref, deflateSync(Buffer.concat([header, object.bytes])))
      fullTrees.add(ref)
    }
    for (const entry of await client.lsTree({ dir, ref })) {
      signal.throwIfAborted()
      const path = prefix + entry.path
      check(
        ++entries <= treeEntryLimit &&
          validPart(entry.path) &&
          request.dir.length + 1 + path.length <= 512,
      )
      if (entry.mode === "040000") {
        await visit(entry.oid, `${path}/`)
      } else {
        check(entry.mode === "100644" || entry.mode === "100755")
        check(!files.has(path) && files.size < fileLimit)
        files.add(path)
        let blob = blobs.get(entry.oid)
        if (!blob) {
          const object = await client.catFile({ dir, oid: entry.oid })
          check(object.type === "blob" && object.bytes.length <= packLimits.objectBytes)
          blob = { size: object.bytes.length, paths: [] }
          blobs.set(entry.oid, blob)
        }
        bytes += blob.size
        check(bytes <= packLimits.expandedBytes)
        blob.paths.push({ path, mode: entry.mode === "100755" ? 0o755 : 0o644 })
      }
    }
  }
  await visit(head, "")
  return { head, files, blobs, bytes }
}

// The SDK's default VFS is not confined to a single repo. Use its adapter
// seam, not a shell. This root is either new staging or a published checkout.
function scopedClient(ws: Workspace, dir: string, download?: Download) {
  let tree: Awaited<ReturnType<typeof inspectTree>> | undefined
  let fullTrees: Set<string> | undefined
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
          check(relative.startsWith(".git/"))
          const size = Buffer.byteLength(data)
          const next = bytes - (sizes.get(p) ?? 0) + size
          check(next <= download.capacity)
          const pack = relative.startsWith(".git/objects/pack/")
          if (pack && p.endsWith(".pack")) {
            check(typeof data !== "string")
            fullTrees = checkPack(data)
          }
          fs.writeFileSync(p, data, options)
          sizes.set(p, size)
          bytes = next
          if (pack && p.endsWith(".idx")) {
            check(!tree && fullTrees)
            tree = await inspectTree(client, dir, download, fullTrees, (oid, content) => {
              const folder = path(`${dir}/.git/objects/${oid.slice(0, 2)}`)
              bytes += content.length
              check(bytes <= download.capacity)
              fs.mkdirSync(folder, { recursive: true })
              fs.writeFileSync(`${folder}/${oid.slice(2)}`, content)
            })
            bytes += tree.bytes
            check(bytes <= download.capacity)
          }
        },
      },
    }),
  })({ ws })
  return {
    client,
    get bytes() {
      return bytes
    },
    get tree() {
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
  await client.clone({
    url: download.request.url,
    dir,
    depth: 1,
    singleBranch: true,
    noTags: true,
    paths: [],
  })
  const { tree } = repo
  check(tree)
  // Computer resolves all missing files in parallel, including their delta
  // bases. Materialize one blob at a time and share it across matching paths.
  const fs = ws.provider()
  let count = 0
  let bytes = 0
  for (const [oid, blob] of tree.blobs) {
    const { bytes: data } = await client.catFile({ dir, oid })
    check(data.length === blob.size)
    const content = Buffer.from(data.buffer, data.byteOffset, data.length)
    for (const { path, mode } of blob.paths) {
      if (!count || count === 512 || bytes + blob.size > 8 * MiB) {
        check(await download.permitted())
        count = bytes = 0
      }
      download.signal.throwIfAborted()
      const full = `${dir}/${path}`
      if (path.includes("/"))
        fs.mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true })
      fs.writeFileSync(full, content, { mode })
      count++
      bytes += blob.size
    }
  }
  // Only build the index for the files already on disk. The adapter refuses
  // SDK writes outside .git, so a mismatch cannot trigger a second checkout.
  check(await download.permitted())
  download.signal.throwIfAborted()
  await client.checkout({ dir, ref: "HEAD", paths: ["."] })
  const branch = await client.currentBranch({ dir })
  const files = await client.lsFiles({ dir })
  check(branch && tree.head === (await client.revParse({ dir, ref: "HEAD" })))
  check(tree.files.size === files.length && files.every((p) => tree.files.has(p)))
  check((await client.status({ dir })).length === 0)
  return { ...download.request, head: tree.head, branch, files: files.length, bytes: repo.bytes }
}
