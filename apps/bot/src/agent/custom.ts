import type { Model } from "@earendil-works/pi-ai"
import * as completions from "@earendil-works/pi-ai/api/openai-completions"
import type { CustomProvider } from "@narumitw/rise-contracts"
import { validEndpoint } from "@narumitw/rise-contracts/endpoints"
import { readJson } from "../admin/json"

export type Endpoint = CustomProvider & { version: string }

export function validModelId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,159}$/.test(id)
}

export function parseCustom(input: CustomProvider): CustomProvider | undefined {
  if (
    !input ||
    typeof input.id !== "string" ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(input.id) ||
    typeof input.name !== "string" ||
    !input.name.trim() ||
    input.name.length > 80 ||
    !validEndpoint(input.endpoint, "provider") ||
    !Array.isArray(input.modelIds) ||
    input.modelIds.length > 100 ||
    !input.modelIds.every(validModelId)
  )
    return
  return {
    id: input.id,
    name: input.name.trim(),
    endpoint: input.endpoint,
    modelIds: [...new Set(input.modelIds)],
  }
}

export async function discover(endpoint: string, key: string) {
  const response = await fetch(`${endpoint}/models`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  })
  if (!response.ok) {
    await response.body?.cancel()
    return
  }
  const data = (await readJson<{ data: { id: string }[] }>(response))?.data
  if (!Array.isArray(data) || !data.length || data.length > 100) return
  const ids = new Set<string>()
  for (const entry of data) {
    if (!validModelId(entry?.id) || entry.id.includes(key)) return
    ids.add(entry.id)
  }
  return [...ids]
}

export function customModel(
  provider: string,
  id: string,
  baseUrl: string,
): Model<"openai-completions"> {
  return {
    provider,
    id,
    name: id,
    api: "openai-completions",
    baseUrl,
    input: ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16384,
    maxTokens: 1024,
  }
}

export function customStream(endpoint: string) {
  const send: typeof fetch = async (url, init) => {
    const request = new Request(url, init)
    if (request.method !== "POST" || request.url !== `${endpoint}/chat/completions`)
      throw new Error("Unexpected custom endpoint")
    return fetch(request, { redirect: "error" })
  }
  return {
    stream: (model, input, options) =>
      completions.stream(model, input, { ...options, fetch: send }),
    streamSimple: (model, input, options) =>
      completions.streamSimple(model, input, { ...options, fetch: send }),
  } satisfies Pick<typeof completions, "stream" | "streamSimple">
}
