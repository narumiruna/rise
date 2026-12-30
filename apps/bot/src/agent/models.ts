import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai"
import * as completions from "@earendil-works/pi-ai/api/openai-completions"
import {
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  type Provider,
} from "@earendil-works/pi-ai/models"
import { builtinProviders, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all"
import { CLOUDFLARE_WORKERS_AI_MODELS } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai.models"
import type { AgentModel, AgentProvider } from "@narumitw/rise-contracts"
import { approvedEndpoint, approvedOrigins, customModel, customStream } from "./custom"

export type ModelEnv = Env & {
  ENCRYPTION_KEY?: string
  OPENAI_API_KEY?: string
  ANTHROPIC_API_KEY?: string
  CUSTOM_PROVIDER_ORIGINS?: string
  MCP_SERVER_ORIGINS?: string
  MCP_OAUTH_ORIGINS?: string
}

export type Snapshot = AgentModel & {
  grant?: number
  mcp?: { id: string; revision: string }[]
  thinkingLevel?: ModelThinkingLevel
  revision?: number
  source?: AgentProvider["source"]
  endpoint?: string
  version?: string
}

// Only these binding models share the OpenAI stream and thinking controls below.
const workersModels = [
  CLOUDFLARE_WORKERS_AI_MODELS["@cf/google/gemma-4-26b-a4b-it"],
  CLOUDFLARE_WORKERS_AI_MODELS["@cf/zai-org/glm-4.7-flash"],
] as const

export const defaultModel: AgentModel = {
  provider: workersModels[0].provider,
  modelId: workersModels[0].id,
}

const registry = createModels()
for (const provider of builtinProviders()) registry.setProvider(provider)
export function authProvider(id: string): Provider | undefined {
  return registry.getProvider(id)
}

const transports = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "openai-codex-responses",
])
const reasons = new Map([
  [
    "github-copilot",
    "Rise does not start Pi sign-in automatically because it could change the model policy for your GitHub account.",
  ],
  ["cloudflare-ai-gateway", "A Cloudflare account and a separate AI Gateway setup are required."],
  ["azure", "An Azure deployment endpoint is required."],
  ["google-ai-ultra", "An app-specific Google OAuth client is required."],
  ["google-vertex", "A Google Cloud project and region are required."],
  ["amazon-bedrock", "AWS request signing and a region are required."],
])

function supported(model: Model<Api>) {
  return (
    transports.has(model.api) &&
    model.baseUrl.startsWith("https://") &&
    !model.baseUrl.includes("{")
  )
}
type CatalogEntry = Pick<AgentProvider, "id" | "name" | "apiKey" | "oauth" | "unavailable"> & {
  models: { id: string; name: string; thinkingLevels: ModelThinkingLevel[] }[]
}
function describe(id: string): CatalogEntry {
  const provider = authProvider(id)
  const name = provider?.name ?? id
  if (id === defaultModel.provider)
    return {
      id,
      name: "Cloudflare Workers AI",
      apiKey: false,
      oauth: false,
      models: workersModels.map((m) => ({ id: m.id, name: m.name, thinkingLevels: ["off"] })),
    }
  const chat = registry.getModels(id)
  const models = chat
    .filter(supported)
    .map((m) => ({ id: m.id, name: m.name, thinkingLevels: getSupportedThinkingLevels(m) }))
  const unavailable =
    reasons.get(id) ??
    (!chat.length
      ? "No chat models are available."
      : !models.length
        ? "This Worker does not yet support this provider’s transport protocol."
        : undefined)
  return {
    id,
    name,
    unavailable,
    apiKey: !unavailable && Boolean(provider?.auth.apiKey?.login),
    oauth:
      !unavailable &&
      Boolean(provider?.auth.oauth) &&
      (id === "openai-codex" || id === "kimi-coding" || id === "xai"),
    models: unavailable ? [] : models,
  }
}

export const builtins = new Map(
  [
    ...new Set([
      defaultModel.provider,
      ...registry.getProviders().map((p) => p.id),
      ...getBuiltinProviders(),
    ]),
  ].map((id) => [id, describe(id)]),
)

function workersAI(ai: Ai) {
  // Only the inference payload goes to the binding, never SDK HTTP headers.
  const inference: typeof fetch = async (url, init) => {
    const request = new Request(url, init)
    const { model, messages, tools } = await request.json<ChatCompletionsInput>()
    const selected = workersModels.find((item) => item.id === model)
    if (!selected) throw new Error("Unknown Workers AI model")
    return ai.run(
      selected.id,
      {
        messages,
        tools,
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

// Attach only the selected model. Pi resolves credentials just before each
// generation (including an alarm retry), never from the persisted queue.
export function agentModels(env: ModelEnv) {
  const models = createModels()
  function prepare(
    chatId: number,
    snapshot: Snapshot,
    isCurrent: () => boolean,
    permitted: () => Promise<boolean>,
  ) {
    models.clearProviders()
    const { provider: id, modelId, endpoint } = snapshot
    const auth = {
      apiKey: {
        name: id,
        resolve: async () => {
          // /reset removes the queued job without changing provider access.
          if (!isCurrent()) throw new Error("Chat job cancelled")
          const auth = await env.ACCESS.getByName("admin").authorize(chatId, snapshot)
          if (!auth || !isCurrent() || (snapshot.mcp && !(await permitted())))
            throw new Error("Provider access unavailable")
          return { auth }
        },
      },
    }
    if (id === defaultModel.provider) {
      models.setProvider(
        createProvider({
          id,
          auth,
          models: workersModels.filter((m) => m.id === modelId),
          api: workersAI(env.AI),
        }),
      )
    } else if (
      endpoint &&
      approvedEndpoint(endpoint, approvedOrigins(env.CUSTOM_PROVIDER_ORIGINS)) &&
      !builtins.has(id)
    ) {
      models.setProvider(
        createProvider({
          id,
          auth,
          models: [customModel(id, modelId, endpoint)],
          api: customStream(endpoint),
        }),
      )
    } else {
      const p = authProvider(id)
      const model = registry.getModel(id, modelId)
      if (p && model && supported(model) && !builtins.get(id)?.unavailable) {
        models.setProvider({ ...p, auth, getModels: () => [model], getAllModels: () => [model] })
      }
    }
  }
  return { models, prepare }
}
