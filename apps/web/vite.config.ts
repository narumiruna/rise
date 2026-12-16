import { defineConfig } from "vite"

export default defineConfig({
  build: {
    rolldownOptions: {
      // Radix's "use client" boundaries have no effect in a browser-only build.
      checks: { moduleLevelDirective: false },
      output: {
        codeSplitting: { groups: [{ name: "i18n", test: /\/src\/i18n\// }] },
      },
    },
  },
})
