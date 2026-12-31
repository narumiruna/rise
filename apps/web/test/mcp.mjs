import assert from "node:assert/strict"
import { test } from "node:test"
import { validEndpoint } from "@narumitw/rise-contracts/endpoints"
import { createIntl } from "react-intl"
import { message, messages } from "../src/i18n/messages.ts"
import {
  approveOrigin,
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

test("MCP IDs are checked before discovery", () => {
  for (const id of ["a", fields.id, "a".repeat(32)]) assert.ok(validId(id))
  for (const id of ["", "1", "Docs", "a/b", "a_b", "a".repeat(33)]) assert.ok(!validId(id))
})

test("MCP and provider forms accept public HTTPS endpoints, with a trailing slash only for MCP", () => {
  for (const url of [origin, fields.endpoint, "https://api.other.net/v1"]) {
    assert.ok(validEndpoint(url, "mcp"))
    assert.ok(validEndpoint(url, "provider"))
    assert.ok(validEndpoint(`${url}/`, "mcp"))
    assert.ok(!validEndpoint(`${url}/`, "provider"))
  }
  for (const url of [
    "not a URL",
    "http://docs.example.com",
    "https://user@docs.example.com",
    `${origin}:443/mcp`,
    "https://127.0.0.1/mcp",
    "https://localhost",
    "https://api.internal",
    `${origin}/a/../b`,
    `${origin}/mcp?`,
    `${origin}/#fragment`,
  ]) {
    assert.ok(!validEndpoint(url, "mcp"), url)
    assert.ok(!validEndpoint(url, "provider"), url)
  }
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

test("OAuth approval resumes one discovery with its draft, not a Bearer token or unrelated sites", () => {
  const original = connection({ ...fields, mode: "oauth" }, saved, undefined, draft)
  const first = "https://login.example.com"
  const second = "https://auth.example.com"
  const prompt = {
    connection: { ...original, token: "unused" },
    oauthOrigins: [],
    confirmOrigin: first,
  }
  const resume = approveOrigin(prompt)
  assert.deepEqual(resume, { ...original, login: true, oauthOrigins: [first] })
  assert.deepEqual(prompt.oauthOrigins, [])
  assert.deepEqual(
    approveOrigin({ ...prompt, oauthOrigins: resume.oauthOrigins, confirmOrigin: second }),
    {
      ...original,
      login: true,
      oauthOrigins: [first, second],
    },
  )
  assert.deepEqual(resume.oauthOrigins, [first])
  assert.deepEqual(connection({ ...fields, mode: "oauth" }, saved, undefined, draft), original)
  const changed = connection({ ...fields, endpoint: `${origin}/new`, mode: "oauth" }, saved)
  assert.deepEqual(changed, {
    ...fields,
    endpoint: `${origin}/new`,
    revision: "v1",
    authMode: "oauth",
  })
  assert.deepEqual(approveOrigin({ ...prompt, connection: changed, confirmOrigin: second }), {
    ...changed,
    draft: undefined,
    login: true,
    oauthOrigins: [second],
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
  assert.deepEqual(consume("error=unexpectedScope"), { error: "mcp.unexpectedScope" })
  assert.deepEqual(consume("draft=not-a-uuid"), { error: "mcp.expired" })
  assert.deepEqual(consume(`draft=${draft}&draft=${draft}`), { error: "mcp.expired" })
  for (const input of ["constructor", "__proto__", "<b>untrusted</b>"]) {
    assert.deepEqual(consume(`error=${input}`), { error: "admin.failed" })
    assert.equal(mcpError(input), "admin.failed")
  }
})

test("OAuth start navigates only to the server or a reviewed HTTPS site for this connection", () => {
  const oauthOrigins = ["https://auth.example.com"]
  const url = `${oauthOrigins[0]}/authorize?response_type=code`
  assert.equal(authorizationUrl(url, fields.endpoint, oauthOrigins), url)
  assert.equal(authorizationUrl(`${origin}/authorize`, fields.endpoint, []), `${origin}/authorize`)
  assert.throws(() => authorizationUrl(url, fields.endpoint, []))
  for (const invalid of [
    "javascript:void(0)",
    "//other.example.com",
    "http://example.com",
    "https://user@auth.example.com",
    "https://auth.example.com.other.net/authorize",
    `${url}#fragment`,
  ]) {
    assert.throws(() => authorizationUrl(invalid, fields.endpoint, oauthOrigins))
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
