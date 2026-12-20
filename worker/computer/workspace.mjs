import { DurableObject } from "cloudflare:workers"
import { getWorkspace, withWorkspace } from "@cloudflare/computer"
import { WorkerShellBackend } from "@cloudflare/computer/backends/worker-shell"

export { WorkspaceServiceProxy } from "@cloudflare/computer"

const maxBytes = 64 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
function validText(text) {
  return typeof text === "string" && !text.includes("\0") && encoder.encode(text).length <= maxBytes
}

function result(ok, text) {
  const output = text.length > 16000 ? `${text.slice(0, 15988)}\n[truncated]` : text
  return { ok, output }
}

export class Computer extends withWorkspace(DurableObject, ({ ctx, env }) => ({
  storage: ctx.storage,
  backends: [
    new WorkerShellBackend({
      ctx,
      loader: env.LOADER,
      workspace: { binding: "COMPUTER", id: ctx.id.toString() },
      egress: { mode: "none" },
    }),
  ],
})) {
  async run(tool, args) {
    using workspace = await getWorkspace(this)
    const { fs } = workspace
    await fs.mkdir("/workspace", { recursive: true })
    if (tool === "bash") {
      const { command } = args
      if (
        typeof command !== "string" ||
        !command.trim() ||
        command.length > 4096 ||
        command.includes("\0")
      )
        return result(false, "Invalid command")
      using run = await workspace.runtime.exec(command, {
        cwd: "/workspace",
        encoding: "utf8",
        timeoutMs: 10000,
      })
      const { stdout, stderr, exitCode, truncated } = await run.result()
      const output = [
        exitCode && `Exit code: ${exitCode}`,
        truncated && "[truncated]",
        stdout,
        stderr,
      ]
        .filter(Boolean)
        .join("\n")
      return result(exitCode === 0, output || "Command completed")
    }

    const { path, content, oldText, newText } = args
    if (
      typeof path !== "string" ||
      path.length > 512 ||
      /[\\\0]/.test(path) ||
      path.split("/").some((part) => !part || part.startsWith("."))
    )
      return result(false, "Invalid workspace path")
    const target = `/workspace/${path}`
    if (tool === "write") {
      if (!validText(content)) return result(false, "Expected text up to 64 KiB")
      await fs.writeFile(target, content, { exclusive: true })
      return result(true, `Created ${path}`)
    }
    if (tool !== "read" && tool !== "edit") return result(false, "Tool not allowed")
    if ((await fs.stat(target)).size > maxBytes) return result(false, "File exceeds 64 KiB")
    const data = await new Response(await fs.readFile(target)).bytes()
    let text
    try {
      text = decoder.decode(data)
    } catch {
      return result(false, "Expected a UTF-8 file")
    }
    if (!validText(text)) return result(false, "Expected a text file")
    if (tool === "read") return result(true, text)
    if (!oldText || !validText(oldText) || !validText(newText)) return result(false, "Invalid edit")
    const index = text.indexOf(oldText)
    if (index < 0 || index !== text.lastIndexOf(oldText))
      return result(false, "Expected exactly one match")
    const updated = text.slice(0, index) + newText + text.slice(index + oldText.length)
    if (!validText(updated)) return result(false, "Edited file exceeds 64 KiB")
    await fs.writeFile(target, updated)
    return result(true, `Edited ${path}`)
  }
}

export default {
  async fetch(request, env) {
    const { workspace, tool, args } = await request.json()
    try {
      return Response.json(await env.COMPUTER.getByName(workspace).run(tool, args))
    } catch (error) {
      if (error.code === "EEXIST") return Response.json(result(false, "File already exists"))
      if (error.code === "ENOENT") return Response.json(result(false, "File not found"))
      return new Response(null, { status: 500 })
    }
  },
}
