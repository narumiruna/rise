import { type Checkout, type CloneRequest, check, checkout } from "./git-client"
import type { GitScope } from "./git-tools"
import { directoryFor, type Repositories, stage } from "./repositories"

export const gitCancelled = "Git 設定已變更，這次複製已取消，未建立工作目錄。"
const key = "git-job"
type Job = { id: number; request: CloneRequest; analysis?: boolean } & (
  | { phase: "reserved"; taskId: number; callId: string }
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

  scope(
    id: number,
    text: string,
    current: () => boolean,
    permitted: () => Promise<boolean>,
    analysis?: string,
  ): GitScope {
    const pending = (taskId: number) => {
      const job = this.get()
      if (job?.id === id && job.phase === "reserved" && job.taskId === taskId) return job
    }
    // Pi can return a completed submission without repeating any of its reads.
    const published = () => {
      const job = this.get()
      if (job?.id === id && job.phase === "published" && job.analysis && job.repo.dir === analysis)
        return job
    }
    return {
      text,
      analysis,
      permitted,
      active: () => this.get()?.id === id,
      inspected: () => Boolean(published()?.inspected),
      recordInspection: () => {
        const job = published()
        check(job && current())
        if (!job.inspected) this.storage.kv.put<Job>(key, { ...job, inspected: true })
      },
      reserve: (request, taskId, callId) => {
        check(current() && !analysis && !this.get())
        // Pi can commit the nested call before the enclosing script finishes.
        // This record is not permission to start a download.
        this.storage.kv.put<Job>(key, { id, request, phase: "reserved", taskId, callId })
      },
      reservation: (taskId) => pending(taskId)?.callId,
      finishScript: (taskId, success) => {
        const job = pending(taskId)
        check(job && current() && !analysis)
        if (success) this.storage.kv.put<Job>(key, { id, request: job.request, phase: "deciding" })
        else this.storage.kv.delete(key)
      },
    }
  }

  // The original model turn interprets the user's intent, not a keyword list.
  finishTurn(id: number, answer?: string) {
    const job = this.get()
    if (job?.id !== id) return false
    if (job.phase === "reserved") return true
    if (job.phase !== "deciding") return false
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
    warning: string,
  ) {
    const { id, request } = job
    const save = (message: string) => {
      if (!current()) return
      const text = Array.from(message).slice(0, 4096).join("")
      this.storage.kv.put<Job>(key, { id, request, phase: "reply", text })
      return text
    }
    if (job.phase === "reply") return job.text
    const cancelled = () => save(gitCancelled + warning)
    if (job.phase !== "published" && !(await permitted())) return cancelled()
    // A reboot before host confirmation leaves no authority to run the
    // clone. Do not resubmit a writable script to reconstruct that decision.
    if (job.phase === "reserved") return save("Git clone 在確認前中斷，沒有建立工作目錄。")
    if (job.phase === "downloading") return save("Git clone 已中斷，沒有建立工作目錄。")
    if (job.phase === "queued") {
      const directory = directoryFor(destination)
      this.storage.kv.put<Job>(key, { ...job, phase: "downloading" })
      this.#active = new AbortController()
      const signal = AbortSignal.any([this.#active.signal, AbortSignal.timeout(120_000)])
      try {
        const repo = await checkout(this.repos.workspace, stage(id), {
          request,
          signal,
          permitted,
          capacity: this.repos.available(directory, request.dir),
        })
        if (!(await permitted()) || !current()) return cancelled()
        signal.throwIfAborted()
        job = { ...job, phase: "published", repo }
        const published = job
        this.repos.publish(id, directory, repo, () => this.storage.kv.put(key, published))
      } catch {
        if (!(await permitted())) return cancelled()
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
    const skipped = () => save(`${result}\nGit 設定已變更，未完成分析。${warning}`)
    if (!(await permitted()) || !current()) return skipped()
    const answer = await analyze(dir).catch(() => undefined)
    if (!(await permitted()) || !current()) return skipped()
    return save(`${result}\n${answer?.trim() || "未能完成分析。"}`)
  }
}
