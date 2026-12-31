import { Buffer } from "node:buffer"
import { Workspace } from "@cloudflare/computer"
import { type Checkout, check, fileLimit, validPart } from "./git-client"

const MiB = 1024 * 1024
export const pageBytes = 32 * 1024
export const stage = (id: number) => `/git-stage-${id}`
export const directoryFor = (destination: string) => `/rise-${encodeURIComponent(destination)}`

export function workspacePath(directory: string, path: string) {
  check(path.length <= 512 && (path === "/workspace" || path.startsWith("/workspace/")))
  return directory + path.slice("/workspace".length)
}

// Only an atomic publication creates a managed repo. An ordinary directory
// named .git has no authority to make Git operate on its parent.
export class Repositories {
  readonly workspace: Workspace
  constructor(private storage: DurableObjectStorage) {
    this.workspace = new Workspace({ storage })
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS git_repos (
      root TEXT PRIMARY KEY, head TEXT NOT NULL, bytes INTEGER NOT NULL, files INTEGER NOT NULL)`)
  }

  get(root: string) {
    return this.storage.sql
      .exec<{ head: string; bytes: number; files: number }>(
        "SELECT head, bytes, files FROM git_repos WHERE root = ?",
        root,
      )
      .toArray()[0]
  }

  // A destination can have multiple sibling repositories. Only hide metadata
  // in managed roots, including when searching from the workspace root.
  exclusions(path: string, directory: string, exclude: string[] = []) {
    if (path !== directory) return this.get(path) ? [...exclude, ".git"] : exclude
    const roots = this.storage.sql.exec<{ root: string }>(
      "SELECT root FROM git_repos WHERE instr(root, ?) = 1",
      `${directory}/`,
    )
    return [
      ...exclude,
      ...roots.toArray().map(({ root }) => `${root.slice(directory.length + 1)}/.git`),
    ]
  }

  filePath(directory: string, path: string) {
    const full = workspacePath(directory, path)
    const [, , name, ...parts] = path.split("/")
    if (!parts.every(validPart)) check(!this.get(`${directory}/${name}`))
    return full
  }

  private capacity() {
    const { used } = this.storage.sql
      .exec<{ used: number }>("SELECT coalesce(sum(bytes), 0) AS used FROM git_repos")
      .one()
    return 64 * MiB - used
  }

  available(directory: string, dir: string) {
    const fs = this.workspace.provider()
    fs.mkdirSync(directory, { recursive: true })
    check(fs.lstatSync(directory).isDirectory())
    const root = workspacePath(directory, dir)
    check(!this.get(root))
    try {
      fs.lstatSync(root)
      throw new Error("Destination exists")
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error
    }
    const capacity = Math.min(16 * MiB, this.capacity())
    check(capacity > 0)
    return capacity
  }

  publish(id: number, directory: string, repo: Checkout, complete: () => void) {
    this.storage.transactionSync(() => {
      check(repo.bytes <= this.available(directory, repo.dir))
      const root = workspacePath(directory, repo.dir)
      this.workspace.provider().renameSync(stage(id), root)
      this.storage.sql.exec(
        "INSERT INTO git_repos (root, head, bytes, files) VALUES (?, ?, ?, ?)",
        root,
        repo.head,
        repo.bytes,
        repo.files,
      )
      complete()
    })
  }

  // The text tools request parent creation separately. Defer it in a repo
  // so a refused write cannot leave directories outside the file quota.
  async mkdir(directory: string, path: string, options?: { recursive?: boolean }) {
    const full = this.filePath(directory, path)
    if (this.get(`${directory}/${path.split("/")[2]}`)) return
    await this.workspace.fs.mkdir(full, options)
  }

  async write(directory: string, path: string, content: Uint8Array, options?: { mode?: number }) {
    check(content.byteLength <= pageBytes)
    const full = this.filePath(directory, path)
    const root = `${directory}/${path.split("/")[2]}`
    const repo = this.get(root)
    if (!repo) return this.workspace.fs.writeFile(full, content, options)
    const fs = this.workspace.provider()
    this.storage.transactionSync(() => {
      const original = fs.existsSync(full) ? fs.lstatSync(full) : undefined
      if (original) check(original.isFile() && original.size <= pageBytes)
      const delta = content.byteLength - (original?.size ?? 0)
      const files = repo.files + (original ? 0 : 1)
      check(files <= fileLimit && repo.bytes + delta <= 16 * MiB && delta <= this.capacity())
      // Give replacements a fresh inode in this transaction. Git can then
      // detect an equal-size edit in the checkout second without rehashing
      // and refreshing the entire index for each unchanged file.
      if (original) fs.unlinkSync(full)
      else fs.mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true })
      fs.writeFileSync(full, Buffer.from(content), { mode: options?.mode ?? original?.mode })
      this.storage.sql.exec(
        "UPDATE git_repos SET bytes = bytes + ?, files = ? WHERE root = ?",
        delta,
        files,
        root,
      )
    })
  }
}
