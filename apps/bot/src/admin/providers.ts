import type { ModelThinkingLevel } from "@earendil-works/pi-ai"
import type {
  AgentModel,
  AgentPolicy,
  AgentProvider,
  AgentSettings,
  ProviderAction,
} from "@narumitw/rise-contracts"
import {
  approvedEndpoint,
  approvedOrigins,
  discover,
  type Endpoint,
  parseCustom,
} from "../agent/custom"
import { builtins, defaultModel, type ModelEnv, type Snapshot } from "../agent/models"
import { ProviderAuth } from "./auth"

type Policy = AgentPolicy & { thinkingLevel: ModelThinkingLevel }
const policyKey = "agent-policy"
const customKey = "custom-providers"

function same(a: AgentModel, b: AgentModel) {
  return a.provider === b.provider && a.modelId === b.modelId
}

function reference(value: AgentModel): AgentModel {
  return { provider: value.provider, modelId: value.modelId }
}

export class Providers {
  readonly auth: ProviderAuth
  readonly #kv: DurableObjectStorage["kv"]
  readonly #origins: string[]
  #custom: Endpoint[]
  #policy: Policy
  #writing = false

  constructor(storage: DurableObjectStorage, env: ModelEnv) {
    this.#kv = storage.kv
    this.auth = new ProviderAuth(storage, env)
    this.#origins = approvedOrigins(env.CUSTOM_PROVIDER_ORIGINS)
    this.#custom = this.#kv.get<Endpoint[]>(customKey) ?? []
    const previous = this.#kv.get<Policy>(policyKey)
    if (previous) this.#policy = previous
    else {
      const current = this.#kv.get<AgentModel>("agent-model") ?? defaultModel
      this.#policy = {
        current,
        allowed: [current],
        thinkingLevel: this.#levels(current)?.[0] ?? "off",
      }
      this.#kv.put(policyKey, this.#policy)
    }
  }

  #endpoint(id: string) {
    return this.#custom.find((item) => item.id === id)
  }

  #levels(model: AgentModel): ModelThinkingLevel[] | undefined {
    if (!model) return
    const entry = builtins.get(model.provider)
    if (entry) return entry.models.find((m) => m.id === model.modelId)?.thinkingLevels
    const custom = this.#endpoint(model.provider)
    if (
      custom &&
      approvedEndpoint(custom.endpoint, this.#origins) &&
      custom.modelIds.includes(model.modelId)
    )
      return ["off"]
  }

  #provider(id: string): AgentProvider | undefined {
    const config = this.#endpoint(id)
    if (!config && !builtins.has(id)) return
    const { source, secretAvailable, credentialUnreadable } = this.auth.status(id, config?.endpoint)
    if (config) {
      return {
        id,
        name: config.name,
        endpoint: config.endpoint,
        source,
        secretAvailable,
        credentialUnreadable,
        apiKey: true,
        oauth: false,
        missingSecret: null,
        unavailable: approvedEndpoint(config.endpoint, this.#origins)
          ? undefined
          : "The administrator has not approved this endpoint’s origin.",
        models: config.modelIds.map((id) => ({ id, name: id, thinkingLevels: ["off"] })),
      }
    }
    const entry = builtins.get(id)
    if (!entry) return
    const secret =
      id === "openai" ? "OPENAI_API_KEY" : id === "anthropic" ? "ANTHROPIC_API_KEY" : null
    return {
      ...entry,
      source,
      secretAvailable,
      credentialUnreadable,
      missingSecret: source ? null : secret,
    }
  }

  settings(): AgentSettings {
    const providers: AgentProvider[] = []
    for (const id of [...builtins.keys(), ...this.#custom.map((c) => c.id)]) {
      const provider = this.#provider(id)
      if (provider) providers.push(provider)
    }
    return {
      ...this.#policy,
      providers,
      codex: this.auth.codexStatus(),
      login: this.auth.login(),
      encryptionAvailable: this.auth.encryptionAvailable,
      customOrigins: this.#origins,
    }
  }

  snapshot(): Snapshot {
    const { current, thinkingLevel } = this.#policy
    const custom = this.#endpoint(current.provider)
    const { revision, source } = this.auth.status(current.provider, custom?.endpoint)
    return {
      ...current,
      thinkingLevel,
      source,
      revision,
      endpoint: custom?.endpoint,
      version: custom?.version,
    }
  }

  // Pre-upgrade jobs had no revision. They can only use the original, unchanged
  // built-in provider. A removed credential or endpoint must not redirect them.
  matches(job: Snapshot) {
    const levels = this.#levels(job)
    if (
      !levels ||
      (job.thinkingLevel && !levels.includes(job.thinkingLevel)) ||
      !this.#policy.allowed.some((item) => same(item, job))
    )
      return false
    const custom = this.#endpoint(job.provider)
    if (custom?.endpoint !== job.endpoint || custom?.version !== job.version) return false
    const { revision, source } = this.auth.status(job.provider, job.endpoint)
    return Boolean(
      source &&
        revision === (job.revision ?? 0) &&
        (job.source === undefined || job.source === source),
    )
  }

  async check(id: string) {
    const provider = this.#provider(id)
    if (!provider || provider.unavailable) return false
    return this.auth.check(id, provider.endpoint)
  }

  async discover(id: string, endpoint?: string) {
    const config = this.#endpoint(id)
    if (!config || !approvedEndpoint(config.endpoint, this.#origins)) return 400
    if (endpoint !== config.endpoint) return 409
    const { revision } = this.auth.status(id, config.endpoint)
    const auth = await this.auth.resolve(id, config.endpoint)
    if (!auth || config !== this.#endpoint(id)) return 409
    const modelIds = await discover(config.endpoint, auth.apiKey).catch(() => undefined)
    if (
      config !== this.#endpoint(id) ||
      revision !== this.auth.status(id, config.endpoint).revision
    )
      return 409
    return modelIds ? { modelIds } : 502
  }

  // Administrative writes are short local operations. Keep them separate from
  // the long-running device login, discovery, and token refresh network calls.
  async change(action: ProviderAction | AgentPolicy | AgentModel, policy: boolean) {
    if (!action || typeof action !== "object") return 400
    if (this.#writing) return 409
    this.#writing = true
    try {
      if (policy) return await this.#setPolicy(action as AgentPolicy | AgentModel)
      return await this.#connect(action as ProviderAction)
    } finally {
      this.#writing = false
    }
  }

  async #setPolicy(input: AgentPolicy | AgentModel) {
    const legacy = !("current" in input)
    const current = legacy ? input : input.current
    const levels = this.#levels(current)
    if (!levels) return 400
    const allowed = legacy ? this.#policy.allowed : input.allowed
    if (!Array.isArray(allowed) || !allowed.length || allowed.length > 256) return 400
    const selected = legacy
      ? same(current, this.#policy.current)
        ? this.#policy.thinkingLevel
        : levels[0]
      : input.thinkingLevel
    const thinkingLevel = levels.find((level) => level === selected)
    if (!thinkingLevel) return 400
    const valid: AgentModel[] = []
    const toCheck = new Set([current.provider])
    for (const item of allowed) {
      if (!this.#levels(item) || valid.some((m) => same(m, item))) return 400
      if (!this.#policy.allowed.some((m) => same(m, item))) toCheck.add(item.provider)
      valid.push(reference(item))
    }
    if (!valid.some((item) => same(item, current))) return 409
    for (const id of toCheck) if (!(await this.check(id))) return 409
    const policy = { current: reference(current), thinkingLevel, allowed: valid }
    this.#kv.put(policyKey, policy)
    this.#kv.put("agent-model", policy.current)
    this.#policy = policy
    return 200
  }

  async #connect(input: ProviderAction) {
    if (input.action === "save") {
      const value = parseCustom(input.provider, this.#origins)
      if (!value || builtins.has(value.id)) return 400
      const previous = this.#endpoint(value.id)
      if (!previous && this.#custom.length >= 32) return 409
      if (
        this.#policy.allowed.some(
          (m) => m.provider === value.id && !value.modelIds.includes(m.modelId),
        )
      )
        return 409
      const changed = previous && previous.endpoint !== value.endpoint
      if (changed) await this.auth.disconnect(value.id)
      const version = !previous || changed ? crypto.randomUUID() : previous.version
      this.#custom = [...this.#custom.filter((item) => item.id !== value.id), { ...value, version }]
      this.#kv.put(customKey, this.#custom)
      return 200
    }
    const id = input.id
    if (typeof id !== "string") return 400
    const entry = this.#provider(id)
    if (!entry || entry.source === "binding") return 400
    switch (input.action) {
      case "remove": {
        if (!entry.endpoint) return 400
        if (this.#policy.allowed.some((m) => m.provider === id)) return 409
        await this.auth.disconnect(id)
        this.#custom = this.#custom.filter((p) => p.id !== id)
        this.#kv.put(customKey, this.#custom)
        return 200
      }
      case "disconnect":
        await this.auth.disconnect(id)
        return 200
      case "cancel":
        return this.auth.cancel(id, input.operationId) ? 200 : 409
      case "setKey":
        if (
          !entry.apiKey ||
          entry.unavailable ||
          typeof input.key !== "string" ||
          !/^[!-~]{1,8192}$/.test(input.key.trim())
        )
          return 400
        if (input.endpoint !== entry.endpoint) return 409
        return (await this.auth.setKey(id, input.key, entry.endpoint)) ? 200 : 409
      case "useSecret":
        return entry.secretAvailable && (await this.auth.useSecret(id)) ? 200 : 409
      case "login":
        if (!entry.oauth) return 400
        return (await this.auth.start(id)) ? 200 : 409
      default:
        return 400
    }
  }
}
