// The cross-site navigation has no Strict cookie. Finish from this new
// same-origin document instead of relaxing the admin cookie or accepting a GET.
export function mcpCallback() {
  const nonce = btoa(crypto.randomUUID())
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Rise</title>
<script nonce="${nonce}">
(async () => {
  const query = new URLSearchParams(location.search)
  const path = location.pathname
  history.replaceState(null, "", path)
  const page = "/?section=MCP+Servers#"
  let result = "error=expired"
  try {
    const data = {path}
    for (const field of ["code", "state", "iss", "error"]) {
      const values = query.getAll(field)
      if (values.length > 1) throw Error()
      if (values.length) data[field] = values[0]
    }
    const response = await fetch("/api/agent/mcp/oauth/finish", {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)
    })
    const body = await response.json()
    if (response.ok) result = "draft=" + encodeURIComponent(body.draft)
    else if (response.status !== 401) result = "error=" + encodeURIComponent(body.error)
  } catch {}
  location.replace(page + result)
})()
</script>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      },
    },
  )
}
