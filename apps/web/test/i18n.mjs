import assert from "node:assert/strict"
import { readdir } from "node:fs/promises"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { parse, TYPE } from "@formatjs/icu-messageformat-parser"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createIntl, IntlProvider } from "react-intl"
import { createServer } from "vite"
import { defaultLocale, initialLocale, languages, rememberLocale } from "../src/i18n/locale.ts"
import { message, messages } from "../src/i18n/messages.ts"

test("only manual language choices override the browser's ordered preferences", () => {
  const saved = new Map()
  const browser = {
    navigator: { languages: ["fr-FR", "ja-JP"], language: "en-GB" },
    localStorage: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
    },
  }
  assert.equal(initialLocale(browser), "ja")
  assert.equal(saved.size, 0)
  rememberLocale("en", browser)
  assert.deepEqual([...saved], [["rise.locale", "en"]])
  assert.equal(initialLocale(browser), "en")
  for (const invalid of ["", "en-US", "constructor", "toString", "fr"]) {
    saved.set("rise.locale", invalid)
    assert.equal(initialLocale(browser), "ja")
  }
  for (const [tags, expected] of [
    [["zh-Hant-TW", "en"], "zh-TW"],
    [["zh-CN", "ja"], "zh-TW"],
    [["bad_tag", "en-GB"], "en"],
    [["de-DE"], "zh-TW"],
    [[], "en"],
  ]) {
    browser.navigator.languages = tags
    assert.equal(initialLocale(browser), expected)
  }
})

test("blocked storage does not prevent detection or switching", () => {
  const browser = {
    navigator: { languages: ["ja"] },
    get localStorage() {
      throw new Error("Storage blocked")
    },
  }
  assert.equal(initialLocale(browser), "ja")
  assert.doesNotThrow(() => rememberLocale("en", browser))
})

function placeholders(text) {
  const names = new Set()
  function visit(elements) {
    for (const element of elements) {
      if (element.type === TYPE.literal || element.type === TYPE.pound) continue
      if (element.type === TYPE.tag) {
        names.add(`<${element.value}>`)
        visit(element.children)
      } else {
        names.add(element.value)
        if (element.options) {
          for (const option of Object.values(element.options)) visit(option.value)
        }
      }
    }
  }
  visit(parse(text))
  return names
}

function checkCatalog(reference, catalog) {
  assert.deepEqual(Object.keys(catalog).sort(), Object.keys(reference).sort())
  for (const [id, text] of Object.entries(catalog)) {
    assert.ok(typeof text === "string" && text.trim(), id)
    assert.deepEqual(placeholders(text), placeholders(reference[id]), id)
  }
}

test("every locale has the same message IDs, ICU arguments and rich text tags", async () => {
  const files = await readdir(new URL("../src/i18n/locales/", import.meta.url))
  assert.deepEqual(
    files.sort(),
    Object.keys(languages)
      .map((locale) => `${locale}.json`)
      .sort(),
  )
  assert.deepEqual(Object.keys(messages).sort(), Object.keys(languages).sort())
  for (const catalog of Object.values(messages)) checkCatalog(messages[defaultLocale], catalog)
})

test("catalog checks catch missing, empty, malformed and mismatched messages", () => {
  const reference = { label: "<b>{name}</b>" }
  assert.throws(() => checkCatalog(reference, {}))
  for (const label of [" ", "{name", "<b>{user}</b>", "<i>{name}</i>"]) {
    assert.throws(() => checkCatalog(reference, { label }))
  }
})

test("format counts with each locale's plural rules and insert names verbatim", () => {
  const captions = {
    en: ["0 approved chats", "1 approved chat", "2 approved chats"],
    ja: [0, 1, 2].map((n) => `承認済みのチャット（${n} 件）`),
    "zh-TW": [0, 1, 2].map((n) => `已核准的聊天室（${n}）`),
  }
  for (const [locale, expected] of Object.entries(captions)) {
    const intl = createIntl({ locale, defaultLocale, messages: messages[locale] })
    const format = (count) => intl.formatMessage(message("chats.approvedCount"), { count })
    assert.deepEqual([0, 1, 2].map(format), expected)
    const name = "test <name> {1}"
    assert.ok(intl.formatMessage(message("providers.connected"), { name }).includes(name))
  }
})

test("worker setup localizes instructions without rendering the registration secret", async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  const { WorkerSetup } = await vite.ssrLoadModule("/src/worker-setup.tsx")
  const enrollment = { pool: "studio", token: "never-render-this", expiresAt: Date.now() + 900000 }
  for (const [locale, catalog] of Object.entries(messages)) {
    const markup = renderToStaticMarkup(
      createElement(
        IntlProvider,
        { locale, messages: catalog },
        createElement(WorkerSetup, { enrollment }),
      ),
    )
    assert.ok(markup.includes(catalog["workers.setup"].replace("{pool}", enrollment.pool)))
    assert.ok(!markup.includes(enrollment.token))
    assert.ok(markup.includes(catalog["workers.mode"]))
    assert.ok(markup.includes(catalog["workers.local"]))
    assert.ok(catalog["workers.mode"].includes("workerd"))
    assert.ok(!catalog["workers.start"].includes("./workspace"))
    assert.ok(markup.includes("Docker Compose"))
    assert.ok(!markup.includes("compose.yaml"))
    for (const filename of ["worker.env", "registration-token"]) {
      assert.ok(markup.includes(`${filename}</button>`))
      const download = catalog["workers.downloadFile"].replace("{file}", filename)
      const copy = catalog["workers.copyFile"].replace("{file}", filename)
      assert.ok(markup.includes(`aria-label="${download}"`))
      assert.ok(markup.includes(`aria-label="${copy}"`))
    }
    assert.ok(markup.includes('role="status"'))
    assert.ok(markup.includes("npm run worker:computer -- &quot;$HOME/rise-computer&quot;"))
    assert.ok(!markup.includes("docker compose up"))
  }
})

test("a missing translation falls back to Traditional Chinese rather than the message ID", () => {
  const intl = createIntl({
    locale: "ja",
    defaultLocale,
    messages: {},
    onError: (error) => assert.equal(error.code, "MISSING_TRANSLATION"),
  })
  assert.equal(intl.formatMessage(message("auth.signIn")), "登入")
})
