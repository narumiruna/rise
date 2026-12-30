import { defineWranglerConfig } from "wrangler/experimental-config"
import { readWorker } from "./cloudflare.config.ts"

export default defineWranglerConfig(({ mode }) => {
  const { assets, build } = readWorker(mode)
  return {
    types: { generate: false },
    assetsDirectory: assets && `../../${assets.directory}`,
    build: build && { command: build.command, cwd: "../.." },
  }
})
