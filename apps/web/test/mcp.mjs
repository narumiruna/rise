import assert from "node:assert/strict"
import { test } from "node:test"
import { createIntl } from "react-intl"
import { message, messages } from "../src/i18n/messages.ts"
import {
  approvedEndpoint,
  authorizationUrl,
  connection,
  mcpError,
  takeMcpReturn,
  validId,
} from "../src/mcp.ts"

const origin = "https://docs.example.com"
const fields = { id: "docs-2", endpoint: `${origin}/mcp` }
const saved = { ...fields, revision: "v1", authMode: "bearer", hasToken: true }
const draft = "01234567-89ab-4cde-8234-567890abcdef"

test("MCP IDs and approved HTTPS endpoints are checked before discovery", () => {
  for (const id of ["a", fields.id, "a".repeat(32)]) assert.ok(validId(id))
  for (const id of ["", "1", "Docs", "a/b", "a_b", "a".repeat(33)]) assert.ok(!validId(id))
  for (const url of [origin, fields.endpoint, `${origin}/v1/mcp/`]) {
    assert.ok(approvedEndpoint(url, [origin]))
    assert.ok(!approvedEndpoint(url, []))
  }
  for (const url of [
    "not a URL",
    "http://docs.example.com",
    "https://user@docs.example.com",
    `${origin}:443/mcp`,
    `${origin}.example.net`,
    `${origin}/a/../b`,
    `${origin}/mcp?`,
    `${origin}/#fragment`,
  ])
    assert.ok(!approvedEndpoint(url, [origin]), url)
})

test("MCP auto-detection is anonymous and existing Bearer tokens are bound to the saved endpoint", () => {
  assert.deepEqual(connection({ ...fields, mode: "auto" }), { ...fields, authMode: "none" })
  const bearer = { ...fields, mode: "bearer" }
  assert.deepEqual(connection(bearer, saved), { ...fields, authMode: "bearer", revision: "v1" })
  const moved = { ...bearer, endpoint: `${origin}/other` }
  assert.throws(() => connection(moved, saved))
  assert.deepEqual(connection(moved, saved, "replacement"), {
    id: fields.id,
    endpoint: moved.endpoint,
    revision: "v1",
    authMode: "bearer",
    token: "replacement",
  })
  assert.deepEqual(connection({ ...fields, mode: "none" }, saved, "unused"), {
    ...fields,
    revision: "v1",
    authMode: "none",
    token: null,
  })
})

test("OAuth drafts are only sent with OAuth, never with a Bearer token", () => {
  const oauth = { ...fields, mode: "oauth" }
  assert.deepEqual(connection(oauth, saved, "unused", draft), {
    ...fields,
    revision: "v1",
    authMode: "oauth",
    draft,
  })
  assert.deepEqual(connection({ ...fields, mode: "bearer" }, saved, undefined, draft), {
    ...fields,
    revision: "v1",
    authMode: "bearer",
  })
})

test("MCP callbacks strip the fragment and accept only an opaque draft or a known error", () => {
  function consume(hash) {
    const location = new URL(`https://rise.example.com/?section=MCP+Servers#${hash}`)
    const calls = []
    const result = takeMcpReturn({
      location,
      history: { replaceState: (...args) => calls.push(args) },
    })
    assert.deepEqual(calls, [[null, "", "/?section=MCP+Servers"]])
    return result
  }
  assert.deepEqual(consume(`draft=${draft}`), { draft })
  assert.deepEqual(consume("error=authentication"), { error: "mcp.authentication" })
  assert.deepEqual(consume("draft=not-a-uuid"), { error: "mcp.expired" })
  assert.deepEqual(consume(`draft=${draft}&draft=${draft}`), { error: "mcp.expired" })
  for (const input of ["constructor", "__proto__", "<b>untrusted</b>"]) {
    assert.deepEqual(consume(`error=${input}`), { error: "admin.failed" })
    assert.equal(mcpError(input), "admin.failed")
  }
})

test("OAuth start only navigates to HTTPS authorization URLs", () => {
  const url = "https://auth.example.com/authorize?response_type=code"
  assert.equal(authorizationUrl(url), url)
  for (const invalid of [
    "javascript:void(0)",
    "//other.example.com",
    "http://example.com",
    "https://user@example.com",
    `${url}#fragment`,
  ]) {
    assert.throws(() => authorizationUrl(invalid))
  }
})

test("all locales handle zero, short and long tool lists and render names verbatim", () => {
  const id = "<b>{name}</b>"
  for (const [locale, catalog] of Object.entries(messages)) {
    const intl = createIntl({ locale, messages: catalog })
    for (const count of [0, 1, 4, 16]) {
      const text = intl.formatMessage(message("mcp.tested"), { count, id })
      assert.ok(text.includes(String(count)) && text.includes(id))
    }
  }
})
