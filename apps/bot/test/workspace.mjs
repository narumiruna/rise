import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"

const scripts = new Map()
let gate

export function analysisPrompt(prompt, code) {
  scripts.set(`Git analysis: ${prompt}`, code)
}
export function scriptPrompt(update, code, suffix = "") {
  const prompt = `workspace ${update}${suffix}`
  scripts.set(prompt, code)
  return prompt
}

// Echo the tool message so tests observe exactly what the model received.
export function scriptResponse(body, completion) {
  const last = body.messages.at(-1)
  const prompt = body.messages.findLast((m) => m.role === "user")?.content
  const code = scripts.get(prompt)
  if (!code) return
  if (last.role === "tool" && scripts.has(`Git analysis: ${prompt}`))
    return completion("GIT_ANALYZE")
  if (last.role === "tool" && typeof code === "string" && code.startsWith("/* unsupported */"))
    return new Response("unsupported tool result", { status: 400 })
  if (last.role === "tool" && !(typeof code === "string" && code.startsWith("/* repeat */")))
    return completion(last.content)
  const calls = typeof code === "string" ? [{ id: `call_${body.messages.length}`, code }] : code
  const tool_calls = calls.map(({ id, code }, index) => ({
    index,
    type: "function",
    id,
    function: { name: "codemode", arguments: JSON.stringify({ code }) },
  }))
  const chunk = (delta, finish_reason = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  return new Response(
    [chunk({ role: "assistant", tool_calls }), chunk({}, "tool_calls"), "data: [DONE]\n\n"].join(
      "",
    ),
    { headers: { "Content-Type": "text/event-stream" } },
  )
}

export async function holdSandbox() {
  gate.started.resolve()
  await gate.resume.promise
  return new Response()
}

export async function duringScript(start, ...changes) {
  const gates = changes.map(() => ({
    started: Promise.withResolvers(),
    resume: Promise.withResolvers(),
  }))
  gate = gates[0]
  try {
    await start()
    for (const [index, change] of changes.entries()) {
      await Promise.race([
        gate.started.promise,
        wait(5000, null, { ref: false }).then(() => assert.fail("Sandbox did not reach call")),
      ])
      await change()
      if (gates[index + 1]) gate = gates[index + 1]
      gates[index].resume.resolve()
    }
  } finally {
    for (const held of gates) held.resume.resolve()
  }
}

export function registerWorkspaceTests({
  restart,
  admin,
  send,
  delivered,
  requests,
  deliveries,
  modelSettings,
  gemma,
  glm,
  rejectDelivery,
  session,
  access,
}) {
  const run = async (id, update, code, extra) => {
    const prompt = scriptPrompt(update, code)
    await send(id, update, id < 0 ? `@risebot ${prompt}` : prompt, extra)
    return (await delivered(id, update)).text
  }

  test("Workspace: Workers AI offers only codemode and runs QuickJS across Workers", async () => {
    await restart("workspace")
    await admin(401, "approve")
    const offset = requests.length
    const result = await run(
      401,
      1,
      `return [6 * 7, ALL_TOOLS.map(t => t.name).sort(), typeof models, typeof fetch, typeof process]`,
    )
    assert.deepEqual(
      requests[offset].tools?.map((t) => t.function.name),
      ["codemode"],
    )
    assert.deepEqual(Object.keys(requests[offset]).sort(), [
      "chat_template_kwargs",
      "max_completion_tokens",
      "messages",
      "model",
      "stream",
      "tools",
    ])
    assert.match(
      result,
      /42,\["edit","find","git_branch","git_clone","git_diff","git_log","git_status","grep","ls","read","write"\],"undefined","undefined","undefined"/,
    )
    assert.equal(requests[offset + 1].messages.at(-1).role, "tool")
    assert.doesNotMatch(JSON.stringify(requests[offset]), /無法存取外部工具/)
    assert.match(await send(401, 100, "/help"), /共用.*檔案[\s\S]*workspace[\s\S]*保留/)
  })

  test("Workspace: discovery describes the available text tools and limits", async () => {
    const id = 443
    await restart("workspace-api")
    await admin(id, "approve")
    const result = await run(id, 250, 'return await api("read", "grep")')
    assert.match(result, /32 KiB/)
    assert.doesNotMatch(result, /256 ?KB|PDF|image|regex|regular expression/i)
    assert.match(result, /literal/i)
    const description = requests.at(-1).tools[0].function.description
    assert.doesNotMatch(description, /image\(|commands and the network/)
    assert.match(description, /api\(/)
  })

  test("Workspace: large read and search pages keep their continuation fields", async () => {
    const id = 446
    await restart("workspace-pages")
    await admin(id, "approve")
    assert.match(
      await run(
        id,
        280,
        `
      const path="/workspace/pages"
      const content="123456789012345\\n".repeat(2000)+"x"
      await tools.write({path,content})
      const page=JSON.parse(await tools.read({path}))
      const rest=JSON.parse(await tools.read({path,offset:page.nextOffset,byteOffset:page.nextByteOffset}))
      return page.content+"\\n"+rest.content === content
    `,
      ),
      /Output:\s*true$/,
    )
    assert.match(
      await run(
        id,
        281,
        `
      const path="/workspace/search"
      await tools.write({path,content:("word"+"a".repeat(1018)+"\\n").repeat(32)})
      const page=JSON.parse(await tools.grep({path,query:"word"}))
      const rest=JSON.parse(await tools.grep({path,query:"word",offset:page.nextOffset}))
      return [page.nextOffset === page.count, page.count+rest.count]
    `,
      ),
      /\[true,32\]/,
    )
  })

  test("Workspace: accepted relative paths can be read by their absolute find result", async () => {
    const id = 447
    await restart("workspace-paths")
    await admin(id, "approve")
    const result = await run(
      id,
      282,
      `
      const path=("a".repeat(99)+"/").repeat(5)+"x"
      const rejected=await tools.write({path:path+"yz",content:"bad"}).then(()=>false,()=>true)
      await tools.write({path,content:"ok"})
      const match=JSON.parse(await tools.find({pattern:"**/x"})).entries[0].path
      return [rejected,match.length,await tools.read({path:match})]
    `,
    )
    assert.match(result, /\[true,512,"ok"\]/)
  })

  test("Workspace: ambiguous tool call IDs cannot repeat a script", async () => {
    const id = 444
    await restart("workspace-call-ids")
    await admin(id, "approve")
    for (const [i, ids] of [
      [undefined, undefined],
      ["same", "same"],
      ["a", "b"],
    ].entries()) {
      await run(id, 251 + i * 2, [
        { id: ids[0], code: 'store("first",(load("first")??0)+1)' },
        { id: ids[1], code: 'store("second",(load("second")??0)+1)' },
      ])
      const result = await run(id, 252 + i * 2, 'return [load("first")??0,load("second")??0]')
      assert.match(result, i === 2 ? /\[1,1\]/ : /\[0,0\]/)
    }
  })

  test("Workspace: share files across group topics, survive reset, restart and model changes, isolate chats", async () => {
    const id = -402
    await restart("workspace-group")
    await admin(id, "approve")
    await admin(403, "approve")
    const result = await run(
      id,
      2,
      `
      const path = "/workspace/todo.md"
      await tools.write({path,content: "- [ ] one\\n- [ ] two"})
      await tools.edit({path,edits:[{oldText:"[ ] one", newText:"[x] one"}]})
      store("file", path)
      const contents = await tools.read({path})
      return contents.split("\\n").filter(s=>s.includes("[ ]")).length
    `,
      { is_topic_message: true, message_thread_id: 1 },
    )
    assert.match(result, /Output:\s*1$/)
    assert.doesNotMatch(result, /one|two|todo/)
    const inspect = `const path = load("file")
      return [path, await tools.read({path}), JSON.parse(await tools.ls({path:"/workspace"})).entries[0].name,
      JSON.parse(await tools.find({pattern:"**/*.md"})).entries[0].path,
      JSON.parse(await tools.grep({query:"two"})).matches[0].path]`
    await modelSettings(glm)
    const same = await run(id, 3, inspect, {
      is_topic_message: true,
      message_thread_id: 2,
      from: { id: 42, is_bot: false },
    })
    assert.match(same, /\[x\] one/)
    assert.equal(same.match(/\/workspace\/todo.md/g)?.length, 3)
    assert.equal(requests.at(-1).model, glm.modelId)
    assert.match(await send(id, 4, "/reset@RiseBot"), /歸零.*保留.*workspace/)
    await restart("workspace-group")
    await modelSettings(gemma)
    assert.match(await run(id, 5, inspect), /\[x\] one/)
    assert.equal(requests.at(-1).messages.filter((m) => m.role === "user").length, 1)
    const other = await run(
      403,
      6,
      `return [load("file") ?? null,JSON.parse(await tools.ls({path:"/workspace"})).count]`,
    )
    assert.match(other, /\[null,0\]/)
  })

  test("Workspace: delivery retry and duplicate updates do not repeat an edit", async () => {
    const id = 404
    await restart("workspace-retry")
    await admin(id, "approve")
    await run(id, 10, 'await tools.write({path:"/workspace/retry",content:"start"})')
    const edit = `await tools.edit({path:"/workspace/retry",edits:[{oldText:"start",newText:"start!"}]})
      store("edits",(load("edits") ?? 0) + 1); return "done"`
    const before = requests.length
    rejectDelivery()
    assert.match(await run(id, 11, edit), /done/)
    await send(id, 11, scriptPrompt(11, edit))
    assert.equal(requests.length, before + 2)
    assert.match(
      await run(id, 12, 'return [await tools.read({path:"/workspace/retry"}),load("edits")]'),
      /\["start!",1\]/,
    )
  })

  test("Workspace: import queued IDs outside the legacy window on upgrade and re-upgrade", async () => {
    const state = "workspace-inbox-import"
    const id = 445
    await restart(state, {}, "workspace-seed")
    await (await access()).seedApproval(id, false)
    for (const n of [260, 270]) {
      const text = scriptPrompt(n, 'await tools.write({path:"/workspace/discarded",content:"bad"})')
      await (await session(id)).queueLegacy({
        updateId: n,
        target: { chatId: id, messageId: n },
        model: gemma,
        text,
      })
      await restart(state)
      await send(id, n + 1, "/reset")
      await send(id, n, text)
      assert.match(
        await run(id, n + 2, 'return JSON.parse(await tools.ls({path:"/workspace"})).count'),
        /Output:\s*0$/,
      )
      await restart(state, {}, "workspace-seed")
    }
  })

  test("Workspace: re-upgrade drops unversioned jobs without proof of continuous approval", async () => {
    const state = "workspace-rollback-grant"
    const id = 448
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    await run(id, 283, 'await tools.write({path:"/workspace/x",content:"kept"})')
    // Observing sendMessage does not guarantee the alarm committed its acknowledgement.
    const chat = await session(id)
    for (let i = 0; i < 100 && !(await chat.drained()); i++) await wait(10)
    assert.ok(await chat.drained())
    await restart(state, {}, "workspace-seed")
    await (await session(id)).queueLegacy({
      updateId: 284,
      target: { chatId: id, messageId: 284 },
      model: gemma,
      text: scriptPrompt(284, 'await tools.write({path:"/workspace/x",content:"stale"})'),
    })
    await restart(state)
    assert.match(
      await run(id, 285, 'return await tools.read({path:"/workspace/x"})'),
      /Output:\s*kept$/,
    )
    assert.equal(deliveries.filter((d) => d.chat_id === id).length, 2)
  })

  test("Workspace: delayed redelivery cannot revive an edit discarded by reset", async () => {
    const id = 440
    await restart("workspace-gate")
    await admin(id, "approve")
    const edit = scriptPrompt(
      111,
      'await tools.edit({path:"/workspace/x",edits:[{oldText:"old",newText:"new"}]})',
    )
    const hold = scriptPrompt(
      110,
      '/* hold */ await tools.write({path:"/workspace/x",content:"old"})',
    )
    await duringScript(
      () => send(id, 110, hold),
      async () => {
        await send(id, 111, edit)
        await send(id, 112, "/reset")
      },
    )
    assert.match(
      await run(id, 113, 'return await tools.read({path:"/workspace/x"})'),
      /Output:\s*old$/,
    )
    for (let i = 0; i < 129; i++) await send(id, 114 + i, "/stats")
    await restart("workspace-gate")
    await send(id, 111, edit)
    assert.match(
      await run(id, 243, 'return await tools.read({path:"/workspace/x"})'),
      /Output:\s*old$/,
    )
    assert.equal(deliveries.filter((d) => d.chat_id === id).length, 2)
  })

  test("Workspace: invalid nested arguments do not send file contents to the model", async () => {
    const id = 449
    await restart("workspace-validation")
    await admin(id, "approve")
    await run(
      id,
      286,
      'await tools.write({path:"/workspace/private",content:"private-marker".repeat(1000)})',
    )
    await send(id, 287, "/reset")
    const offset = requests.length
    const reply = await run(
      id,
      288,
      `
      const content = await tools.read({path:"/workspace/private"})
      await tools.write({content})
    `,
    )
    assert.ok(
      !JSON.stringify(requests.slice(offset)).includes("private-marker"),
      "Provider received nested argument values",
    )
    assert.doesNotMatch(reply, /private-marker/)
    assert.match(reply, /Script failed.*write.*path/s)
    const wrongType = await run(
      id,
      289,
      `
      const path="/workspace/private"
      const edits=await tools.read({path})
      return tools.edit({path,edits}).catch(e=>e.message)
    `,
    )
    assert.match(wrongType, /Invalid edit arguments/)
    assert.ok(!JSON.stringify(requests.slice(offset)).includes("private-marker"))
  })

  test("Workspace: no image output or related store writes reach the model", async () => {
    const id = 441
    await restart("workspace-images")
    await admin(id, "approve")
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP9sAAAAASUVORK5CYII="
    const reply = await run(
      id,
      244,
      `store("image",1); for(let i=0;i<256;i++) image("data:image/png;base64,${png}")`,
    )
    assert.match(reply, /Script failed.*[Ii]mage/s)
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /"image_url"/)
    assert.match(await run(id, 245, 'return load("image") ?? "no image"'), /no image/)
  })

  test("Workspace: large escaped results fail without blocking the next job", async () => {
    const id = 450
    await restart("workspace-escaped")
    await admin(id, "approve")
    const oversized = await run(
      id,
      290,
      'store("saved", true); for(let i=0;i<6;i++) text("\\u0001".repeat(128*1024))',
    )
    assert.match(oversized, /Script failed.*too large/s)
    assert.match(await run(id, 291, 'return load("saved") ?? "working"'), /working/)
  })

  test("Workspace: script line numbers include only the submitted options", async () => {
    const id = 451
    await restart("workspace-lines")
    await admin(id, "approve")
    assert.match(await run(id, 292, 'throw Error("line")'), /codemode\.js:1:/)
    assert.match(
      await run(id, 293, '// @options: {"timeout_ms":5000}\nthrow Error("line")'),
      /codemode\.js:2:/,
    )
  })

  test("Workspace: failed scripts keep completed files but discard store writes and enforce limits", async () => {
    const id = 405
    await restart("workspace-limits")
    await admin(id, "approve")
    assert.match(
      await run(
        id,
        20,
        `await tools.write({path:"/workspace/x",content:"hi"});store("x",1);throw Error("stop")`,
      ),
      /Script failed/,
    )
    assert.match(
      await run(id, 21, `return [await tools.read({path:"/workspace/x"}),load("x")??null]`),
      /\["hi",null\]/,
    )
    assert.match(
      await run(id, 22, `await tools.write({path:"/workspace/x",content:"a".repeat(32769)})`),
      /Script failed/,
    )
    assert.match(
      await run(
        id,
        23,
        `await tools.edit({path:"/workspace/x",edits:[{oldText:"i",newText:"a".repeat(32768)}]})`,
      ),
      /Script failed/,
    )
    assert.match(
      await run(id, 24, `return await tools.read({path:"/workspace/x"})`),
      /Output:\s*hi$/,
    )
    assert.match(await run(id, 25, `store("x","x".repeat(65536))`), /Script failed/)
    assert.match(
      await run(id, 26, `// @options: {"timeout_ms":10000000}\nwhile (true) {}`),
      /timed out/,
    )
    assert.match(
      await run(id, 27, `for(let i=0;i<25;i++) await tools.read({path:"/workspace/x"})`),
      /Script failed/,
    )
    await run(id, 28, `// @options: {"max_output_tokens":1000000}\nreturn "x".repeat(50000)`)
    const output = requests.at(-1).messages.at(-1).content
    assert.match(output, /truncated output/)
    assert.ok(output.length < 9000)
    await run(id, 248, 'return "字".repeat(5440)+"\\n"+"字".repeat(100)')
    const multibyte = requests.at(-1).messages.at(-1).content
    const [content, diagnostics] = multibyte.split("<harness>")
    assert.ok(Buffer.byteLength(content) <= 16 * 1024)
    assert.match(diagnostics, /truncat/i)
    assert.match(
      await run(id, 33, "return new Uint8Array(35 * 1024 * 1024).length"),
      /Script failed/,
    )
    assert.match(
      await run(id, 34, 'return await tools.grep({query:"hi",limit:33})'),
      /Script failed/,
    )
    const offset = requests.length
    assert.match(await run(id, 29, "/* repeat */ return 7"), /無法取得/)
    assert.equal(requests.length - offset, 6)
    assert.match(await run(id, 30, "return load('x') ?? 'recovered'"), /recovered/)
  })

  test("Workspace: a model rejecting a tool result does not replay the script or change provider", async () => {
    const id = 407
    await restart("workspace-unsupported")
    await admin(id, "approve")
    const offset = requests.length
    const result = await run(id, 31, '/* unsupported */ store("runs", (load("runs") ?? 0) + 1)')
    assert.match(result, /無法取得/)
    assert.deepEqual(
      requests.slice(offset).map((r) => r.model),
      [gemma.modelId, gemma.modelId],
    )
    assert.match(await run(id, 32, 'return load("runs")'), /Output:\s*1$/)
  })

  test("Workspace: pre-upgrade jobs cannot inherit file tools without a recorded grant", async () => {
    const state = "workspace-legacy-grants"
    await restart(state, {}, "workspace-seed")
    const active = 430
    const paused = 431
    const revoked = 432
    await (await access()).seedApproval(active, false)
    await (await access()).seedApproval(paused, true)
    const reapproved = 433
    await (await access()).seedApproval(reapproved, false)
    const chats = [active, paused, revoked, reapproved]
    const text = scriptPrompt(90, 'await tools.write({path:"/workspace/legacy",content:"old"})')
    for (const id of chats) {
      await (await session(id)).queueLegacy({
        target: { chatId: id, messageId: 90 },
        updateId: 90,
        model: gemma,
        text,
      })
    }

    await (await access()).legacyReapprove(reapproved)
    await restart(state)
    const start = requests.length
    await admin(active, "approve")
    await admin(paused, "resume")
    await admin(revoked, "approve")
    for (const id of chats) {
      const files = await run(
        id,
        91,
        'return JSON.parse(await tools.ls({path:"/workspace"})).count',
      )
      assert.match(files, /Output:\s*0$/)
    }
    const old = requests.slice(start).filter((r) => r.messages.at(-1).content === text)
    assert.equal(old.length, 2)
    assert.ok(old.every((r) => !r.tools?.length))
    assert.deepEqual(
      deliveries
        .filter((d) => chats.includes(d.chat_id) && d.reply_parameters.message_id === 90)
        .map((d) => d.chat_id),
      [active, reapproved],
    )
  })

  test("Workspace: a same-millisecond reset wakes the next queued script", async () => {
    const id = 408
    await restart("workspace-clock", {}, "workspace-seed")
    await admin(id, "approve")
    const delay = await (await session(id)).queueReset({
      target: { chatId: id, messageId: 35 },
      updateId: 35,
      text: scriptPrompt(35, "return 42"),
    })
    assert.ok(delay > 0, "The next alarm needs a distinct timestamp")
    assert.match((await delivered(id, 35)).text, /Output:\s*42$/)
  })

  test("Workspace: legacy tools, unmarked store, symlinks and interrupted destination switch", async () => {
    const id = 406
    const state = "workspace-upgrade"
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    await (await session(id)).seed()
    await restart(state)
    const result = await run(
      id,
      40,
      `
      const denied = []
      for (const path of ["/other","../other","/workspace/../other","/workspace/link/todo.md"]) {
        for (const name of ["write","edit","read","ls","find","grep"]) {
          try {
            const args={write:{content:"bad"},edit:{edits:[{oldText:"hidden",newText:"bad"}]},grep:{query:"hidden"},find:{pattern:"**"}}
            const directory = ["ls","find","grep"].includes(name)
            await tools[name]({path:directory ? path.replace("/todo.md","") : path,...args[name]})
          } catch { denied.push(name) }
        }
      }
      return denied.length
    `,
    )
    assert.match(result, /Output:\s*24$/)
    const view = await run(
      id,
      42,
      `
      const hits = JSON.parse(await tools.grep({query:"hidden"}))
      const visible = JSON.parse(await tools.find({pattern:"**/*"}))
      await tools.write({path:"/workspace/todo.md",content:"visible"})
      const old = load("owner") ?? "unclaimed"
      store("owner","A")
      return [old,hits.count,visible.entries.map(e=>e.path)]
    `,
    )
    assert.match(view, /\["unclaimed",0,/)
    assert.doesNotMatch(view, /hidden|other|%5B/)
    await restart(state, {}, "workspace-seed")
    await (await session(id)).switchAndStop()
    await restart(state)
    assert.match(
      await run(id, 41, `return [load("owner"), await tools.read({path:"/workspace/todo.md"})]`),
      /\["A","visible"\]/,
    )
  })

  test("Workspace: reset, pause and revoke between nested calls stop stale writes and replies", {
    timeout: 20000,
  }, async () => {
    await restart("workspace-gate")
    for (const [n, action] of ["reset", "pause", "revoke"].entries()) {
      const id = 410 + n
      await admin(id, "approve")
      const prompt = scriptPrompt(
        50 + n,
        `/* hold */
        await tools.write({path:"/workspace/x", content:"before"})
        store("after", true)
        await tools.write({path:"/workspace/x", content:"after"})
        return "stale"
      `,
      )
      const offset = requests.length
      await duringScript(
        () => send(id, 50 + n, prompt),
        async () => {
          if (action === "reset") await send(id, 60 + n, "/reset")
          else {
            await admin(id, action)
            await admin(id, action === "pause" ? "resume" : "approve")
          }
        },
      )
      assert.match(
        await run(
          id,
          70 + n,
          `return [await tools.read({path:"/workspace/x"}), load("after")??null]`,
        ),
        /\["before",null\]/,
      )
      assert.equal(deliveries.filter((d) => d.chat_id === id).length, 1)
      const oldJob = requests
        .slice(offset)
        .filter((r) => r.messages.findLast((m) => m.role === "user")?.content === prompt)
      assert.equal(oldJob.length, 1, `No further inference after ${action}`)
    }
  })

  test("Workspace: interrupted sandbox RPC does not replay completed writes", async () => {
    const id = 415
    await restart("workspace-gate")
    await admin(id, "approve")
    const result = await run(
      id,
      80,
      `/* interrupt */
      const path="/workspace/log"
      const log=await tools.read({path}).catch(()=>"")
      await tools.write({path,content:log+"!"})
      store("end",true)
    `,
    )
    assert.match(result, /Script failed/)
    assert.match(
      await run(id, 81, `return [await tools.read({path:"/workspace/log"}),load("end")??null]`),
      /\["!",null\]/,
    )
  })
}
