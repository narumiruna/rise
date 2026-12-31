// Compare the original spelling as well as the parsed URL. URL normalizes
// default ports, dot segments and credentials that the editor must reject.
export function validOrigin(value: string) {
  return (
    value.length <= 261 &&
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value) &&
    !/\.(?:localhost|local|localdomain|internal|intranet|private|corp|lan|home|arpa|onion|invalid|test|example|alt)$/.test(
      value,
    ) &&
    URL.canParse(value) &&
    new URL(value).origin === value
  )
}

export function validEndpoint(value: string, kind: "mcp" | "provider") {
  if (typeof value !== "string" || value.length > 512 || !URL.canParse(value)) return false
  const { origin, pathname } = new URL(value)
  if (!validOrigin(origin)) return false
  if (value === origin) return true
  return (
    value === origin + pathname &&
    /^(?:\/[\w.-]+)*\/?$/.test(pathname) &&
    (kind === "mcp" || !value.endsWith("/"))
  )
}
