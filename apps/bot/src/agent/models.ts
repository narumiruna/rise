import * as anthropic from "@earendil-works/pi-ai/api/anthropic-messages"
import * as codex from "@earendil-works/pi-ai/api/openai-codex-responses"
import * as completions from "@earendil-works/pi-ai/api/openai-completions"
import * as openai from "@earendil-works/pi-ai/api/openai-responses"
import { createModels, createProvider } from "@earendil-works/pi-ai/models"
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models"
import { CLOUDFLARE_WORKERS_AI_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai.models"
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models"
import { OPENAI_CODEX_MODELS } from "@earendil-works/pi-ai/providers/openai-codex.models"
import type { AgentModel, AgentProvider } from "@narumitw/rise-contracts"

type ModelEnv = Env & { OPENAI_API_KEY?: string; ANTHROPIC_API_KEY?: string }

// Only these binding models share the OpenAI stream and thinking controls below.
const workersModels = [
  CLOUDFLARE_WORKERS_AI_MODELS["@cf/google/gemma-4-26b-a4b-it"],
  CLOUDFLARE_WORKERS_AI_MODELS["@cf/zai-org/glm-4.7-flash"],
] as const

export const defaultModel: AgentModel = {
  provider: workersModels[0].provider,
  modelId: workersModels[0].id,
}

const providers = [
  { id: defaultModel.provider, name: "Cloudflare Workers AI", models: workersModels, secret: null },
  {
    id: "openai-codex",
    name: "OpenAI Codex",
    models: Object.values(OPENAI_CODEX_MODELS),
    secret: null,
  },
  { id: "openai", name: "OpenAI", models: Object.values(OPENAI_MODELS), secret: "OPENAI_API_KEY" },
  {
    id: "anthropic",
    name: "Anthropic",
    models: Object.values(ANTHROPIC_MODELS),
    secret: "ANTHROPIC_API_KEY",
  },
] as const

export function catalog(env: ModelEnv): AgentProvider[] {
  return providers.map(({ id, name, models, secret }) => ({
    id,
    name,
    models: models.map(({ id, name }) => ({ id, name })),
    missingSecret: secret && !env[secret]?.trim() ? secret : null,
  }))
}

function workersAI(ai: Ai) {
  // Only the inference payload goes to the binding, never SDK HTTP headers.
  const inference: typeof fetch = async (url, init) => {
    const request = new Request(url, init)
    const { model, messages } = await request.json<ChatCompletionsInput>()
    const selected = workersModels.find((item) => item.id === model)
    if (!selected) throw new Error("Unknown Workers AI model")
    return ai.run(
      selected.id,
      {
        messages,
        stream: true,
        max_completion_tokens: 1024,
        chat_template_kwargs: { enable_thinking: false },
      },
      { returnRawResponse: true, signal: request.signal },
    )
  }
  return {
    stream: (model, input, options) =>
      completions.stream(model, input, { ...options, fetch: inference }),
    streamSimple: (model, input, options) =>
      completions.streamSimple(model, input, { ...options, fetch: inference }),
  } satisfies Pick<typeof completions, "stream" | "streamSimple">
}

export function agentModels(env: ModelEnv) {
  const models = createModels()
  for (const { id, name, models: choices, secret } of providers) {
    if (id === "openai-codex") {
      models.setProvider(
        createProvider({
          id,
          name,
          models: choices,
          auth: {
            apiKey: {
              name: "ChatGPT OAuth",
              resolve: async () => {
                const apiKey = await env.ACCESS.getByName("admin").codexAccessToken()
                return apiKey ? { auth: { apiKey } } : undefined
              },
            },
          },
          api: codex,
        }),
      )
      continue
    }
    const apiKey = secret ? env[secret]?.trim() : "binding"
    if (!apiKey) continue
    models.setProvider(
      createProvider({
        id,
        name,
        models: choices,
        auth: { apiKey: { name, resolve: async () => ({ auth: { apiKey } }) } },
        api: id === "openai" ? openai : id === "anthropic" ? anthropic : workersAI(env.AI),
      }),
    )
  }
  return models
}
