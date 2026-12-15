import { defineConfig } from "vite"

export default defineConfig({
  // Radix's "use client" boundaries have no effect in a browser-only build.
  build: { rolldownOptions: { checks: { moduleLevelDirective: false } } },
})
