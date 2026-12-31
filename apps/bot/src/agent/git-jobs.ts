import { type Checkout, type CloneRequest, check, checkout } from "./git-client"
import type { GitScope } from "./git-tools"
import { directoryFor, type Repositories, stage } from "./repositories"

const key = "git-job"
type Job = { id: number; request: CloneRequest; analysis?: boolean } & (
  | { phase: "deciding" | "queued" | "downloading" }
  | { phase: "published"; repo: Checkout; inspected?: true }
  | { phase: "reply"; text: string }
)

// One inbox head and one alarm per chat. A job never owns the next row,
// even if it has the same URL, chat grant and destination.
export class GitJobs {
  #active?: AbortController
  constructor(
    private storage: DurableObjectStorage,
    private repos: Repositories,
  ) {}

  cancel() {
    this.#active?.abort()
  }

  get() {
    return this.storage.kv.get<Job>(key)
  }

  async discard(job: Job) {
    await this.repos.workspace.fs.rm(stage(job.id), { recursive: true, force: true })
    this.storage.kv.delete(key)
  }

  scope(id: number, text: string, current: () => boolean, analysis?: string): GitScope {
    // Pi can return a completed submission without repeating any of its reads.
    const published = () => {
      const job = this.get()
      if (job?.id === id && job.phase === "published" && job.analysis && job.repo.dir === analysis)
        return job
    }
    return {
      text,
      analysis,
      inspected: () => Boolean(published()?.inspected),
      recordInspection: () => {
        const job = published()
        check(job && current())
        if (!job.inspected) this.storage.kv.put<Job>(key, { ...job, inspected: true })
      },
      queued: () => Boolean(this.get()),
      confirm: (request) => {
        check(current() && !analysis && !this.get())
        this.storage.kv.put<Job>(key, { id, request, phase: "deciding" })
      },
    }
  }

  // The original model turn interprets the user's intent, not a keyword list.
  finishTurn(id: number, answer?: string) {
    const job = this.get()
    if (job?.id !== id || job.phase !== "deciding") return false
    const analysis = answer ? answer === "GIT_ANALYZE" : undefined
    this.storage.kv.put<Job>(key, { ...job, phase: "queued", analysis })
    return true
  }

  async resume(
    job: Job,
    destination: string,
    current: () => boolean,
    permitted: () => Promise<boolean>,
    analyze: (dir: string) => Promise<string | undefined>,
  ) {
    const { id, request } = job
    const save = (message: string) => {
      if (!current()) return
      const text = Array.from(message).slice(0, 4096).join("")
      this.storage.kv.put<Job>(key, { id, request, phase: "reply", text })
      return text
    }
    if (job.phase === "reply") return job.text
    if (job.phase === "downloading") return save("Git clone 已中斷，沒有建立工作目錄。")
    if (job.phase === "queued") {
      const directory = directoryFor(destination)
      this.storage.kv.put<Job>(key, { ...job, phase: "downloading" })
      this.#active = new AbortController()
      const signal = AbortSignal.any([this.#active.signal, AbortSignal.timeout(30000)])
      try {
        const repo = await checkout(this.repos.workspace, stage(id), {
          request,
          signal,
          permitted,
          capacity: this.repos.available(directory, request.dir),
        })
        if (!(await permitted()) || !current()) return
        signal.throwIfAborted()
        job = { ...job, phase: "published", repo }
        const published = job
        this.repos.publish(id, directory, repo, () => this.storage.kv.put(key, published))
      } catch {
        return save("Git clone 未完成。請確認公開 GitHub 網址、目錄和容量限制。")
      } finally {
        this.#active.abort()
        this.#active = undefined
      }
    }
    check(job.phase === "published")
    const { dir, branch, head } = job.repo
    const result = `已複製到 ${dir}（${branch}，${head.slice(0, 8)}）。`
    if (job.analysis === undefined) return save(`${result}\n無法確認後續要求，未進行分析。`)
    if (!job.analysis) return save(result)
    if (!(await permitted()) || !current()) return
    const answer = await analyze(dir).catch(() => undefined)
    return save(`${result}\n${answer?.trim() || "未能完成分析。"}`)
  }
}
