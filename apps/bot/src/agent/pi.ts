import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { AssistantEntry, Harness, type SubmissionRecord } from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { sessionTools } from "./codemode"
import type { GitScope } from "./git-tools"
import type { McpJob } from "./mcp"
import { agentModels, defaultModel, type Snapshot } from "./models"
import type { Repositories } from "./repositories"
import { selectStore } from "./workspace"

export function destinationOf({ provider, version, revision = 0 }: Snapshot) {
  return JSON.stringify([provider, version, revision])
}

export async function openAgent(ctx: DurableObjectState, env: Env, repos: Repositories) {
  const { storage } = ctx
  const { registry, configure, activate } = sessionTools(ctx, env, repos)
  const agent = configure()
  const { models, prepare } = agentModels(env)
  const harness = await Harness.open(
    await openDurableObjectSqliteStorage(storage),
    {
      models,
      registry,
      settings: {
        stream: { timeoutMs: 45000, transport: "sse" },
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 500 },
      },
    },
    context,
  )
  const root = await harness.root(context, { agent: { ...agent, model: defaultModel } })
  // An unversioned job cannot prove uninterrupted approval. It may
  // finish a legacy text conversation, but must never acquire new tools.
  const textOnly = {
    instructions:
      "你是 Telegram 助理 Rise。簡明回答，使用與提問相同的語言。中文使用台灣繁體中文。使用純文字，不要加上訊息編號。你無法存取外部工具或使用者的裝置。",
    tools: [],
    modelTools: [],
  }
  // Don't resume surviving work with a different job's destination or grant.
  // Submitting an input starts Pi's scheduler, including after a restart.
  const abort = async () => {
    models.clearProviders()
    // A delayed summary retries against the current model registry.
    await root.abort(context, { background: true })
  }
  const reset = async () => {
    await abort()
    await root.reset(undefined, context)
    storage.kv.delete("agent-submission")
  }
  async function submit(updateId: number, text: string, analysis?: string) {
    const input = await root.submit(
      {
        type: "input",
        content: analysis ? `Git analysis: ${text}` : text,
        requestId: `telegram:${updateId}${analysis ? ":git-analysis" : ""}`,
      },
      context,
    )
    return input.wait(context)
  }
  async function answerText(result?: SubmissionRecord) {
    if (result?.type !== "input" || result.status !== "done" || result.conversationId !== root.id)
      return
    const entry = await root.commit((tx) => tx.entry(AssistantEntry, result.answer), context)
    if (entry?.conversationId !== root.id) return
    const message = entry.model?.find((item) => item.role === "assistant")
    return message?.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .trim()
  }
  return {
    reset,
    async abandon(updateId: number) {
      if (storage.kv.get("agent-submission") !== updateId) return
      await abort()
      storage.kv.delete("agent-submission")
    },
    async completedAnswer(updateId: number) {
      // Read the terminal submission only. Never resubmit a writable turn.
      const result = await root.commit(
        (tx) => tx.submissionByRequest(root.id, `telegram:${updateId}`),
        context,
      )
      const answer = await answerText(result)
      if (answer && storage.kv.get("agent-submission") === updateId)
        storage.kv.delete("agent-submission")
      return answer
    },
    async answer(
      chatId: number,
      updateId: number,
      text: string,
      snapshot: Snapshot,
      permitted: (server?: string) => Promise<boolean>,
      isCurrent: () => boolean,
      recoverMcp: McpJob["recoverMcp"],
      git?: GitScope,
    ) {
      const { provider, modelId, thinkingLevel = "off", revision = 0, version } = snapshot
      const existing = await root.agent(context)
      const { model: current, thinkingLevel: previousLevel } = existing
      const legacy = snapshot.grant === undefined
      const destination = destinationOf(snapshot)
      const previous = storage.kv.get<string>("agent-destination")
      // A changed endpoint or account is a new privacy boundary even if its ID is unchanged.
      const unfinished = storage.kv.get<number>("agent-submission")
      const changed =
        (unfinished !== undefined && unfinished !== updateId) ||
        (previous
          ? previous !== destination
          : current?.provider !== provider || Boolean(version || revision))
      const grant = snapshot.grant ?? 0
      if (changed) await reset()
      else if ((storage.kv.get<number>("agent-grant") ?? 0) !== grant) await abort()
      if (!legacy) await selectStore(root, destination)
      if (!(await permitted())) return
      // root() only applies defaults when creating a conversation.
      const desired = legacy ? textOnly : configure(snapshot.mcp, git)
      if (
        existing.instructions !== desired.instructions ||
        existing.tools[0]?.name !== desired.tools[0]?.name
      )
        await root.configure(desired, context)
      prepare(chatId, snapshot, isCurrent, permitted, git?.active)
      if (changed || current?.modelId !== modelId || previousLevel !== thinkingLevel) {
        await root.configure({ model: { provider, modelId }, thinkingLevel }, context)
      }
      storage.kv.put("agent-destination", destination)
      storage.kv.put("agent-grant", grant)
      storage.kv.put("agent-submission", updateId)
      if (!legacy) {
        activate({
          destination,
          git,
          permitted,
          markDispatched() {
            if (!isCurrent()) throw new Error("Chat job cancelled")
            storage.kv.put("mcp-dispatched", updateId)
          },
          authorizeMcp: async (server, live) => {
            if (
              !snapshot.mcp?.some((s) => s.id === server) ||
              !(await permitted(server)) ||
              !live()
            )
              return
            return env.ACCESS.getByName("admin").authorizeMcp(chatId, snapshot, server)
          },
          recoverMcp,
        })
      }
      const result = await submit(updateId, text, git?.analysis).finally(() => activate(undefined))
      storage.kv.delete("agent-submission")
      if (git?.analysis && !git.inspected()) return
      return answerText(result)
    },
  }
}
