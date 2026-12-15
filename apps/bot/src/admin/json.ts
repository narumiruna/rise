export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } })
}

// Enforce the same byte limit for fixed-length and streamed JSON.
export async function readJson<T>(response: Request | Response): Promise<T | undefined> {
  const limit = 128 * 1024
  if (!response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let body = ""
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return
    }
    body += decoder.decode(value, { stream: true })
  }
  return JSON.parse(body + decoder.decode())
}
