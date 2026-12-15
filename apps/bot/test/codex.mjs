import assert from "node:assert/strict"

export const login = {
  approved: false,
  fail: false,
  attempts: 0,
  refreshes: 0,
  refreshError: 0,
  hold: undefined,
  requests: 0,
}

function token(version) {
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "mock-account" } }
  return `mock-access.${btoa(JSON.stringify(claims))}.${version}`
}

// Legacy CodexAuth sealed the Pi OAuth credential without additional data.
export async function legacyGrant(hex) {
  const credential = {
    type: "oauth",
    accountId: "mock-account",
    access: token("old"),
    refresh: "mock-refresh-original",
    expires: Date.now() - 1000,
  }
  const key = await crypto.subtle.importKey("raw", Buffer.from(hex, "hex"), "AES-GCM", false, [
    "encrypt",
  ])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(JSON.stringify(credential)),
  )
  return { iv, data }
}

export async function authorize(request) {
  const path = new URL(request.url).pathname
  if (path === "/api/accounts/deviceauth/usercode") {
    login.attempts++
    if (login.fail) return new Response("private upstream details", { status: 400 })
    return Response.json({ device_auth_id: "mock-device-id", user_code: "ABCD-1234", interval: 1 })
  }
  if (path === "/api/accounts/deviceauth/token") {
    assert.deepEqual(await request.json(), {
      device_auth_id: "mock-device-id",
      user_code: "ABCD-1234",
    })
    if (!login.approved) return new Response(null, { status: 403 })
    return Response.json({
      authorization_code: "mock-authorization",
      code_verifier: "mock-verifier",
    })
  }
  assert.equal(path, "/oauth/token")
  const params = new URLSearchParams(await request.text())
  if (params.get("grant_type") === "refresh_token") {
    login.refreshes++
    if (login.hold) {
      login.hold.started.resolve()
      await login.hold.resume.promise
    }
    if (login.refreshError)
      return new Response("mock-refresh-original", { status: login.refreshError })
    assert.equal(params.get("refresh_token"), "mock-refresh-original")
    return Response.json({
      access_token: token("new"),
      refresh_token: "mock-refresh-rotated",
      expires_in: 3600,
    })
  }
  assert.equal(params.get("code"), "mock-authorization")
  assert.equal(params.get("code_verifier"), "mock-verifier")
  return Response.json({
    access_token: token("old"),
    refresh_token: "mock-refresh-original",
    expires_in: 30,
  })
}

export function checkCodex(request) {
  assert.equal(new URL(request.url).pathname, "/backend-api/codex/responses")
  assert.equal(request.headers.get("Authorization"), `Bearer ${token("new")}`)
  assert.equal(request.headers.get("chatgpt-account-id"), "mock-account")
  login.requests++
}
