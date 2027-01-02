import { join, resolve } from "node:path"
import { experimental_readRawConfig } from "wrangler"

// Use the same Worker definitions as Wrangler dev, type generation and tests.
export function readWorker(mode: string | undefined, root = resolve(import.meta.dirname, "../..")) {
  const file = mode === "rise-sandbox" ? "wrangler.sandbox.jsonc" : "wrangler.jsonc"
  const { rawConfig: config } = experimental_readRawConfig({ config: join(root, file) })
  if (mode !== config.name) throw new Error("Expected --mode rise or --mode rise-sandbox")
  return config
}

export default function config({ mode }: { mode?: string }) {
  const source = readWorker(mode)
  const env: Record<string, unknown> = {}
  for (const name of source.secrets?.required ?? []) env[name] = { type: "secret" }
  if (source.ai) env[source.ai.binding] = { type: "ai" }
  for (const { name, class_name, script_name } of source.durable_objects?.bindings ?? []) {
    env[name] = {
      type: "durable-object",
      worker: script_name ?? source.name,
      exportName: class_name,
    }
  }
  for (const [name, value] of Object.entries(source.vars ?? {})) {
    env[name] = { type: typeof value === "string" ? "text" : "json", value }
  }
  return {
    worker: {
      name: source.name,
      entrypoint: `../../${source.main}`,
      compatibilityDate: source.compatibility_date,
      compatibilityFlags: source.compatibility_flags,
      domains: source.routes?.map((route) => {
        if (typeof route === "string" || !route.custom_domain) {
          throw new Error("Rise requires a custom domain, not a path or wildcard route.")
        }
        return route.pattern
      }),
      workersDev: source.workers_dev,
      previewUrls: source.preview_urls,
      exports: source.exports,
      assets: source.assets && { runWorkerFirst: source.assets.run_worker_first },
      env,
    },
  }
}
