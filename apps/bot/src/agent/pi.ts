import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import { agentModels, defaultModel, type Snapshot } from "./models"

export async function openAgent(storage: DurableObjectStorage, env: Env) {
  const { models, prepare } = agentModels(env)
  const harness = await Harness.open(
    await openDurableObjectSqliteStorage(storage),
    {
      models,
      registry: createRegistry(),
      settings: {
        stream: { timeoutMs: 45000, transport: "sse" },
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 500 },
      },
    },
    context,
  )
  const root = await harness.root(context, {
    agent: {
      model: defaultModel,
      instructions:
        "你是 Telegram 助理 Rise。簡明回答，使用與提問相同的語言。中文使用台灣繁體中文。使用純文字，不要加上訊息編號。你無法存取外部工具或使用者的裝置。",
      tools: [],
    },
  })
  // Don't resume surviving work with a different job's destination or grant.
  // Submitting an input starts Pi's scheduler, including after a restart.
  const reset = async () => {
    models.clearProviders()
    await root.abort(context)
    await root.reset(undefined, context)
    storage.kv.delete("agent-submission")
  }
  return {
    reset,
    async answer(
      chatId: number,
      updateId: number,
      text: string,
      snapshot: Snapshot = defaultModel,
    ) {
      const { provider, modelId, thinkingLevel = "off", revision = 0, version } = snapshot
      const { model: current, thinkingLevel: previousLevel } = await root.agent(context)
      const destination = JSON.stringify([provider, version, revision])
      const previous = storage.kv.get<string>("agent-destination")
      // A changed endpoint or account is a new privacy boundary even if its ID is unchanged.
      const unfinished = storage.kv.get<number>("agent-submission")
      const changed =
        (unfinished !== undefined && unfinished !== updateId) ||
        (previous
          ? previous !== destination
          : current?.provider !== provider || Boolean(version || revision))
      if (changed) await reset()
      prepare(chatId, snapshot)
      if (changed || current?.modelId !== modelId || previousLevel !== thinkingLevel) {
        await root.configure({ model: { provider, modelId }, thinkingLevel }, context)
      }
      storage.kv.put("agent-destination", destination)
      storage.kv.put("agent-submission", updateId)
      const input = await root.submit(
        {
          type: "input",
          content: text,
          requestId: `telegram:${updateId}`,
        },
        context,
      )
      const result = await input.wait(context)
      storage.kv.delete("agent-submission")
      if (result.type !== "input" || result.status !== "done" || result.conversationId !== root.id)
        return
      const entry = await root.commit((tx) => tx.entry(AssistantEntry, result.answer), context)
      if (entry?.conversationId !== root.id) return
      const message = entry.model?.find((item) => item.role === "assistant")
      return message?.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim()
    },
  }
}
