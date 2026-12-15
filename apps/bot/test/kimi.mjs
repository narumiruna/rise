import assert from "node:assert/strict"

export const kimi = {
  approved: false,
  expiresIn: 600,
  verification: "https://www.kimi.com/device",
  attempts: 0,
  refreshes: 0,
  requests: 0,
}

export async function authorizeKimi(request) {
  assert.equal(request.method, "POST")
  const params = new URLSearchParams(await request.text())
  assert.ok(params.get("client_id"))
  const path = new URL(request.url).pathname
  if (path === "/api/oauth/device_authorization") {
    kimi.attempts++
    return Response.json({
      device_code: `mock-kimi-device-${kimi.attempts}`,
      user_code: "KIMI-1234",
      verification_uri: kimi.verification,
      verification_uri_complete: `${kimi.verification}?user_code=KIMI-1234`,
      expires_in: kimi.expiresIn,
      interval: 1,
    })
  }
  assert.equal(path, "/api/oauth/token")
  if (params.get("grant_type") === "refresh_token") {
    assert.equal(params.get("refresh_token"), "mock-kimi-refresh")
    kimi.refreshes++
    return Response.json({
      access_token: "mock-kimi-renewed",
      refresh_token: "mock-kimi-rotated",
      expires_in: 3600,
    })
  }
  assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code")
  assert.equal(params.get("device_code"), `mock-kimi-device-${kimi.attempts}`)
  if (!kimi.approved) return Response.json({ error: "authorization_pending" }, { status: 400 })
  return Response.json({
    access_token: "mock-kimi-initial",
    refresh_token: "mock-kimi-refresh",
    expires_in: 1,
  })
}

export function checkKimi(request, body) {
  assert.equal(request.url, "https://api.kimi.com/coding/v1/chat/completions")
  assert.equal(request.headers.get("authorization"), "Bearer mock-kimi-renewed")
  assert.equal(body.model, "kimi-for-coding")
  assert.equal(body.stream, true)
  kimi.requests++
}
