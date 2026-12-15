import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context"
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable"
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare"
import type { AgentModel } from "@narumitw/rise-contracts"
import { agentModels, defaultModel } from "./models"

export async function openAgent(storage: DurableObjectStorage, env: Env) {
  const harness = await Harness.open(
    await openDurableObjectSqliteStorage(storage),
    {
      models: agentModels(env),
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
  harness.resume()

  return {
    reset: () => root.reset(undefined, context),
    async answer(updateId: number, text: string, model: AgentModel = defaultModel) {
      const current = (await root.agent(context)).model
      if (current?.provider !== model.provider || current.modelId !== model.modelId) {
        // Do not forward the previous provider's transcript to a different service.
        if (current && current.provider !== model.provider) await root.reset(undefined, context)
        await root.configure({ model }, context)
      }
      const input = await root.submit(
        {
          type: "input",
          content: text,
          requestId: `telegram:${updateId}`,
        },
        context,
      )
      const result = await input.wait(context)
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
