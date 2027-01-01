import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { repository } from "./git-server.mjs"
import { analysisPrompt, duringScript, scriptPrompt } from "./workspace.mjs"

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const url = "https://github.com/rise-fixtures/demo"
const project = repository({
  "README.md": "Original line\n",
  src: { "main.txt": "Bluebird entry" },
})
const refs = `GET ${url}.git/info/refs?service=git-upload-pack`
const transfer = [refs, `POST ${url}.git/git-upload-pack`]
export const traffic = []
let respond = project.respond

export function gitOutbound(request) {
  traffic.push(`${request.method} ${request.url}`)
  return respond(request)
}

export function serve(handler = project.respond) {
  traffic.length = 0
  respond = handler
}

// Hold a valid response until the webhook has returned and the test releases it.
export async function duringTransfer(start, change, method = "GET") {
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  serve(async (request) => {
    const response = await project.respond(request)
    if (request.method === method) {
      started.resolve()
      await resume.promise
    }
    return response
  })
  try {
    const [reply] = await Promise.race([
      Promise.all([start(), started.promise]),
      wait(5000, null, { ref: false }).then(() => assert.fail(`Clone did not reach ${method}`)),
    ])
    assert.equal(reply, null)
    await change()
  } finally {
    resume.resolve()
  }
}

const cloneCall = (args = { url }) => `await tools.git_clone(${JSON.stringify(args)})`
export function clonePrompt(update, prefix = "") {
  return scriptPrompt(update, `${prefix}return ${cloneCall()}`, ` clone ${url}`)
}

const requireDenied = `async function denied(name, args) {
  try { await tools[name](args) } catch { return }
  throw Error(name + " unexpectedly succeeded")
}`

function cloned(text, dir = "/workspace/demo", repo = project) {
  for (const value of [dir, "main", repo.head.slice(0, 8)]) assert.ok(text.includes(value), text)
}

function output(text) {
  const match = text.match(/Output:\s*(.+)/s)
  assert.ok(match, text)
  return JSON.parse(match[1])
}

const gitNames = ["git_branch", "git_clone", "git_diff", "git_log", "git_status"]
const discover = `const names=${JSON.stringify(gitNames)}, docs=await api(...names)
  return [ALL_TOOLS.map(t=>t.name).sort(), names.filter(n=>docs.includes("tools."+n+"("))]`
const denyGit = `${requireDenied}
  for (const name of ${JSON.stringify(gitNames)})
    await denied(name,name==="git_clone"?{url:"${url}",dir:"/workspace/other"}:{dir:"/workspace/demo"})`

function discovered(text, enabled) {
  const git = enabled ? gitNames : []
  assert.deepEqual(output(text), [
    ["edit", "find", "grep", "ls", "read", "write", ...git].sort(),
    git,
  ])
}

function cancelled(text) {
  assert.match(text, /Git 設定已變更/)
  assert.match(text, /取消/)
  assert.doesNotMatch(text, /容量|GIT_QUEUED|GIT_ANALYZE|queued/)
}

export function registerGitTests({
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
  setGit,
}) {
  async function setup(state, id, shim) {
    await restart(state, undefined, shim)
    serve()
    await admin(id, "approve")
  }

  async function run(id, update, code, suffix = "", topic) {
    const prompt = scriptPrompt(update, code, suffix)
    const extra = topic && { is_topic_message: true, message_thread_id: topic }
    assert.equal(await send(id, update, id < 0 ? `@risebot ${prompt}` : prompt, extra), null)
    const reply = await delivered(id, update)
    if (topic) assert.equal(reply.message_thread_id, topic)
    return reply.text
  }

  const clone = (id, update, args = { url }, topic) =>
    run(id, update, `return ${cloneCall(args)}`, ` clone ${args.url}`, topic)
  const prompts = (offset) =>
    requests
      .slice(offset)
      .map((r) => r.messages.at(-1))
      .filter((m) => m.role === "user")
      .map((m) => m.content)
  const replies = (id, update) =>
    deliveries.filter((d) => d.chat_id === id && d.reply_parameters.message_id === update)
  async function empty(id, update) {
    const check = 'return JSON.parse(await tools.ls({path:"/workspace"})).count'
    assert.equal(output(await run(id, update, check)), 0)
  }

  test("Git: one switch updates discovery in a group and a private chat without resetting history", async () => {
    const chats = [-8150, 8151]
    await setup("git-settings", chats[0])
    await admin(chats[1], "approve")
    for (const [i, enabled] of [true, false, true].entries()) {
      if (i) await setGit(enabled)
      for (const id of chats) {
        const model = await (await access()).modelForChat(id)
        assert.equal(model.gitRevision, enabled ? i : undefined)
        const offset = requests.length
        discovered(await run(id, i + 1, discover), enabled)
        const { messages, tools } = requests[offset]
        assert.equal(messages.filter((m) => m.role === "user").length, i + 1)
        const instructions = messages.find((m) => m.role === "system").content
        if (enabled) assert.match(instructions, /git_clone/)
        else assert.doesNotMatch(instructions + tools[0].function.description, /git/i)
      }
    }
    assert.deepEqual(traffic, [])
  })

  test("Git: disabling denies all five calls but preserves files, edits, store, metadata protection and quota", async () => {
    const id = 8152
    const state = "git-disabled-files"
    await setup(state, id, "workspace-seed")
    await send(id, 1, clonePrompt(1, 'store("note","kept");'))
    cloned((await delivered(id, 1)).text)
    serve()
    await setGit(false)
    const chat = await session(id)
    const [repo] = (await chat.gitState()).repos
    await chat.setGitUsage(GiB - repo.bytes - 1)
    const result = await run(
      id,
      2,
      `${denyGit}
       const dir="/workspace/demo", path=dir+"/README.md"
       await denied("read",{path:dir+"/.git/HEAD"})
       await denied("write",{path:dir+"/.git/config",content:"bad"})
       await tools.edit({path,edits:[{oldText:"Original",newText:"Modified"}]})
       await tools.write({path:"demo/new",content:"x"})
       await denied("write",{path:"demo/extra",content:"x"})
       return [load("note"),await tools.read({path}),
         JSON.parse(await tools.grep({query:"Modified"})).count,
         JSON.parse(await tools.find({path:dir,pattern:".git/**"})).count]`,
      ` clone ${url}`,
    )
    assert.deepEqual(output(result), ["kept", "Modified line", 1, 0])
    assert.equal(
      (await chat.gitState()).repos.reduce((n, r) => n + r.bytes, 0),
      GiB,
    )
    await restart(state)
    await admin(-8153, "approve")
    await empty(-8153, 1)
    await setGit(true)
    const diff = await run(id, 3, 'return await tools.git_diff({dir:"/workspace/demo"})')
    assert.match(diff, /-\s*Original line/)
    assert.match(diff, /\+\s*Modified line/)
    assert.deepEqual(traffic, [])
  })

  test("Git: restoring a removed model cannot revive a script denied during a Git query", async () => {
    const id = 8168
    await setup("workspace-gate", id)
    cloned(await clone(id, 1))
    const prompt = scriptPrompt(
      2,
      `/* hold */ /* hold second */ await tools.ls({path:"/workspace"})
       await tools.git_branch({dir:"/workspace/demo"}).catch(()=>null)
       await tools.write({path:"demo/README.md",content:"stale"})
       return ${cloneCall({ url, dir: "/workspace/stale" })}`,
      ` copy ${url} again`,
    )
    async function select(current) {
      const result = await modelSettings({ current, allowed: [current], thinkingLevel: "off" })
      assert.equal(result.status, 200)
    }
    await duringScript(
      () => send(id, 2, prompt),
      () => select(glm),
      () => select(gemma),
    )
    assert.match(
      await run(id, 3, 'return await tools.read({path:"demo/README.md"})'),
      /Original line/,
    )
    assert.equal(replies(id, 2).length, 0)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: a running script loses Git even if the switch is back on before its next call", async () => {
    const id = 8154
    await setup("workspace-gate", id)
    cloned(await clone(id, 1))
    const prompt = scriptPrompt(
      2,
      `/* hold */ await tools.ls({path:"demo"})
       ${denyGit}
       return await tools.read({path:"demo/src/main.txt"})`,
      ` clone ${url}`,
    )
    await duringScript(
      () => send(id, 2, prompt),
      async () => {
        await setGit(false)
        await setGit(true)
      },
    )
    assert.match((await delivered(id, 2)).text, /Bluebird entry/)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: disabling before reservation cannot deliver a stale model control message", async () => {
    const id = 8167
    await setup("workspace-gate", id)
    const prompt = scriptPrompt(
      1,
      `/* hold */ await tools.ls({path:"/workspace"}); return ${cloneCall()}`,
      ` clone ${url} and inspect the README`,
    )
    // The model already saw the queue instructions and chooses analysis despite the rejected call.
    analysisPrompt(prompt, 'return await tools.read({path:"demo/README.md"})')
    await duringScript(
      () => send(id, 1, prompt),
      () => setGit(false),
    )
    cancelled((await delivered(id, 1)).text)
    await setGit(true)
    await empty(id, 2)
    assert.deepEqual(traffic, [])
  })

  test("Git: an off/on cycle during GET cancels the clone and leaves queued messages without Git", async () => {
    const id = 8155
    await setup("git-settings-inbox", id, "workspace-seed")
    await duringTransfer(
      () => send(id, 1, clonePrompt(1)),
      async () => {
        await send(id, 2, scriptPrompt(2, discover))
        await setGit(false)
        await send(id, 3, scriptPrompt(3, discover))
        assert.deepEqual(await (await session(id)).queuedGit(), [
          [true, 0],
          [true, 0],
          [false, null],
        ])
        await setGit(true)
      },
    )
    discovered(await run(id, 4, discover), true)
    cancelled((await delivered(id, 1)).text)
    for (const n of [2, 3]) discovered((await delivered(id, n)).text, false)
    assert.deepEqual(traffic, [refs])
    await empty(id, 5)
  })

  test("Git: disabling during transfer releases staging and quota; only the current grant gets a cancellation", async () => {
    const id = 8156
    await setup("git-settings-transfer", id, "workspace-seed")
    const chat = await session(id)
    await chat.setGitUsage(123)
    const before = JSON.stringify(await chat.gitState())
    const cases = [
      ["GET"],
      ["POST"],
      ["POST", "reenable"],
      ["GET", "reset"],
      ["GET", "pause"],
      ["POST", "revoke"],
    ]
    for (const [i, [method, action]] of cases.entries()) {
      const n = i * 3 + 1
      await duringTransfer(
        () => send(id, n, clonePrompt(n)),
        async () => {
          await setGit(false)
          if (action === "reset") await send(id, n + 1, "/reset")
          if (action === "pause" || action === "revoke") {
            await admin(id, action)
            await admin(id, action === "pause" ? "resume" : "approve")
          }
          if (action) await setGit(true)
        },
        method,
      )
      await empty(id, n + 2)
      const notify = !action || action === "reenable"
      assert.equal(replies(id, n).length, Number(notify), action)
      if (notify) cancelled(replies(id, n)[0].text)
      assert.deepEqual(traffic, method === "GET" ? [refs] : transfer)
      assert.equal(JSON.stringify(await chat.gitState()), before)
      if (!action) await setGit(true)
    }
    serve()
    cloned(await clone(id, 20))
    assert.deepEqual(traffic, transfer)
  })

  test("Git: disabling between checkout batches discards partial files and releases the directory", async () => {
    const id = 8171
    await setup("git-checkout-batch", id, "workspace-seed")
    const chat = await session(id)
    // The first file is a prefix of every other file. It must not pull in the next batch.
    const files = { a: "prefix" }
    for (let i = 0; i < 512; i++) files[`a-${String(i).padStart(3, "0")}`] = "sample"
    serve(repository(files).respond)
    await (await access()).holdGitCheck(id, "downloading")
    await duringScript(
      () => send(id, 1, clonePrompt(1)),
      async () => {
        const staged = await chat.stagedFiles()
        assert.equal(staged.length, 512)
        assert.ok(staged.includes("a") && !staged.includes("a-511"))
        assert.deepEqual((await chat.gitState()).repos, [])
        await setGit(false)
      },
    )
    cancelled((await delivered(id, 1)).text)
    await empty(id, 2)
    const state = await chat.gitState()
    assert.deepEqual(state.staging, [])
    assert.deepEqual(state.repos, [])
    assert.deepEqual(traffic, transfer)
    await setGit(true)
    serve()
    cloned(await clone(id, 3))
    assert.deepEqual(traffic, transfer)
  })

  test("Git: a change at confirmation cancels the reservation without replaying the script", async () => {
    const id = 8157
    await setup("git-settings-confirm", id, "workspace-seed")
    await (await access()).holdGitCheck(id, "reserved")
    const prompt = clonePrompt(1, 'store("writes",(load("writes")??0)+1);')
    const offset = requests.length
    await duringScript(
      () => send(id, 1, prompt),
      async () => {
        assert.equal((await (await session(id)).gitState()).phase, "reserved")
        await setGit(false)
      },
    )
    cancelled((await delivered(id, 1)).text)
    assert.equal(requests.length, offset + 1)
    assert.equal(output(await run(id, 2, 'return load("writes")')), 1)
    assert.deepEqual(traffic, [])
  })

  test("Git: revoking published analysis stops inference and retries only the cancellation", async () => {
    const id = 8158
    await setup("workspace-gate", id)
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone ${url} and inspect its entry`)
    analysisPrompt(prompt, '/* hold */ return await tools.read({path:"demo/src/main.txt"})')
    const offset = requests.length
    let held
    await duringScript(
      () => send(id, 1, prompt),
      async () => {
        assert.deepEqual(prompts(offset), [prompt, `Git analysis: ${prompt}`])
        held = requests.length
        await setGit(false)
        await setGit(true)
        rejectDelivery()
      },
    )
    const { text } = await delivered(id, 1)
    cloned(text)
    assert.match(text, /Git 設定已變更/)
    assert.match(text, /分析/)
    assert.doesNotMatch(text, /GIT_|Bluebird entry/)
    assert.equal(requests.length, held)
    assert.match(
      await run(id, 2, 'return await tools.read({path:"demo/src/main.txt"})'),
      /Bluebird entry/,
    )
    assert.equal(replies(id, 1).length, 1)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: cancelling interrupted analysis preserves the existing conversation on restart", async () => {
    const id = 8169
    await setup("workspace-gate", id, "workspace-seed")
    const history = "Remember the green lantern"
    await send(id, 1, history)
    await delivered(id, 1)
    const prompt = scriptPrompt(2, `return ${cloneCall()}`, ` inspect ${url} after publication`)
    analysisPrompt(prompt, '/* hold */ return await tools.read({path:"demo/src/main.txt"})')
    const start = requests.length
    await duringScript(
      () => send(id, 2, prompt),
      async () => {
        const chat = await session(id)
        assert.equal((await chat.gitState()).phase, "published")
        await setGit(false)
        await assert.rejects(chat.interruptGit(), /Interrupted Git turn|reset|disconnected/i)
      },
    )
    const reply = (await delivered(id, 2)).text
    cloned(reply)
    assert.match(reply, /Git 設定已變更.*分析/)
    assert.equal(requests.length, start + 3)
    await send(id, 3, "continue after restart")
    assert.equal((await delivered(id, 3)).text, "Pi says continue after restart")
    assert.ok(requests.at(-1).messages.some((m) => m.role === "user" && m.content === history))
    await setGit(true)
    assert.match(
      await run(id, 4, 'return await tools.read({path:"demo/src/main.txt"})'),
      /Bluebird entry/,
    )
    assert.deepEqual(traffic, transfer)
  })

  test("Git: pre-settings messages require a grant and can use Git only at revision zero", async () => {
    const state = "git-settings-legacy"
    const legacy = 8160
    const initial = 8161
    const stale = 8162
    await restart(state, {}, "workspace-seed")
    serve()
    const acl = await access()
    await acl.seedApproval(legacy, false)
    for (const id of [legacy, initial, stale]) {
      if (id !== legacy) await admin(id, "approve")
      const { gitRevision, ...model } = await acl.modelForChat(id)
      assert.equal(gitRevision, 0)
      if (id === legacy) delete model.grant
      await (await session(id)).queueLegacy({
        updateId: 1,
        target: { chatId: id, messageId: 1 },
        model,
        git: true,
        text: id === legacy ? "legacy text" : scriptPrompt(1, discover),
      })
    }
    await restart(state)
    const offset = requests.length
    for (const id of [legacy, initial, stale]) {
      if (id === stale) {
        await setGit(false)
        await setGit(true)
      }
      await send(id, 2, "continue")
      assert.equal((await delivered(id, 2)).text, "Pi says continue")
      const { text } = await delivered(id, 1)
      if (id === legacy) {
        assert.equal(text, "Pi says legacy text")
        assert.ok(!requests[offset].tools?.length)
      } else discovered(text, id === initial)
    }
    assert.deepEqual(traffic, [])
  })

  test("Git: a restart cannot revive a decision, queued clone or partial download after re-enabling", async () => {
    const state = "git-settings-recovery"
    await restart(state, {}, "workspace-seed")
    serve()
    const jobs = [
      [8163, "deciding"],
      [8164, "queued"],
      [8165, "downloading"],
    ]
    const text = clonePrompt(1)
    for (const [id, phase] of jobs) {
      await admin(id, "approve")
      const model = await (await access()).modelForChat(id)
      if (phase === "queued") delete model.gitRevision
      await (await session(id)).seedGit(
        { updateId: 1, target: { chatId: id, messageId: 1 }, model, text },
        { url: `${url}.git`, dir: "/workspace/demo" },
        phase,
      )
    }
    await setGit(false)
    await restart(state, {}, "workspace-seed")
    await setGit(true)
    for (const [id] of jobs) {
      const offset = requests.length
      await send(id, 1, text)
      await send(id, 2, "continue")
      assert.equal((await delivered(id, 2)).text, "Pi says continue")
      cancelled((await delivered(id, 1)).text)
      assert.equal(requests.length, offset + 1)
      const { phase, staging, repos } = await (await session(id)).gitState()
      assert.equal(phase, undefined)
      assert.deepEqual(staging, [])
      assert.deepEqual(repos, [])
    }
    assert.deepEqual(traffic, [])
  })

  test("Git: a saved reply survives disabling and restart without another clone or analysis", async () => {
    const id = 8166
    const state = "git-settings-reply"
    await setup(state, id, "workspace-seed")
    const chat = await session(id)
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` inspect ${url} before replying`)
    analysisPrompt(prompt, 'return await tools.read({path:"demo/src/main.txt"})')
    const offset = requests.length
    rejectDelivery()
    await send(id, 1, prompt)
    for (let i = 0; i < 250 && (await chat.gitState()).phase !== "reply"; i++) await wait(20)
    const { job } = JSON.parse(await chat.captureGit())
    assert.equal(job.phase, "reply")
    cloned(job.text)
    assert.match(job.text, /Bluebird entry/)
    await setGit(false)
    await restart(state)
    await send(id, 1, prompt)
    await send(id, 2, "continue")
    assert.equal((await delivered(id, 2)).text, "Pi says continue")
    assert.deepEqual(
      replies(id, 1).map((r) => r.text),
      [job.text],
    )
    assert.deepEqual(prompts(offset), [prompt, `Git analysis: ${prompt}`, "continue"])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: Telegram retry and duplicate updates deliver one clone with read-only analysis", async () => {
    const id = 8101
    await setup("git-analysis", id)
    const prompt = scriptPrompt(
      1,
      `await tools.write({path:"/workspace/neighbor",content:"outside"})
       return ${cloneCall()}`,
      ` clone ${url} and analyze`,
    )
    analysisPrompt(
      prompt,
      `${requireDenied}
       const dir="/workspace/demo", path=dir+"/README.md"
       await denied("read",{path:"/workspace/neighbor"})
       await denied("write",{path,content:"changed"})
       await denied("edit",{path,edits:[{oldText:"Original",newText:"changed"}]})
       await denied("git_clone",{url:"${url}",dir:"/workspace/again"})
       return [await tools.read({path:dir+"/src/main.txt"}),JSON.parse(await tools.git_status({dir})).clean]`,
    )
    const offset = requests.length
    rejectDelivery()
    assert.equal(await send(id, 1, prompt), null)
    const reply = await delivered(id, 1)
    cloned(reply.text)
    assert.match(reply.text, /\["Bluebird entry",true\]/)
    await send(id, 1, prompt)
    const check = scriptPrompt(2, 'return await tools.read({path:"/workspace/demo/README.md"})')
    await send(id, 2, check)
    assert.match((await delivered(id, 2)).text, /Original line/)
    assert.deepEqual(prompts(offset), [prompt, `Git analysis: ${prompt}`, check])
    assert.equal(replies(id, 1).length, 1)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: interruption after Pi commits the script cannot lose or run an unconfirmed reservation", async () => {
    const id = 8143
    await restart("git-confirm", {}, "workspace-seed")
    await admin(id, "approve")
    await (await access()).holdGitCheck(id, "reserved")
    serve()
    const prompt = clonePrompt(1, 'store("writes",(load("writes")??0)+1);')
    const offset = requests.length
    await duringScript(
      () => send(id, 1, prompt),
      async () => {
        const chat = await session(id)
        const { job } = JSON.parse(await chat.captureGit())
        assert.equal(job.phase, "reserved")
        assert.ok(Number.isInteger(job.taskId))
        assert.match(job.callId, /\/c1$/)
        assert.deepEqual(traffic, [])
        await assert.rejects(chat.interruptGit(), /Interrupted Git turn|reset|disconnected/i)
      },
    )
    const reply = (await delivered(id, 1)).text
    const check = scriptPrompt(2, 'return load("writes")')
    await send(id, 2, check)
    assert.match(reply, /確認前中斷/)
    assert.doesNotMatch(reply, /GIT_|queued/)
    assert.equal(output((await delivered(id, 2)).text), 1)
    assert.deepEqual(prompts(offset), [prompt, check])
    assert.deepEqual(traffic, [])
    assert.equal(await send(id, 1, prompt), null)
    cloned(await clone(id, 3))
    assert.deepEqual(traffic, transfer)
    assert.equal(replies(id, 1).length, 1)
  })

  test("Git: reboot recovers the analysis decision without resubmitting a writable turn", async () => {
    const id = 8140
    const state = "git-decision"
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    serve()
    // Persist the original Pi submission, but seed its Git reservation separately
    // so the alarm cannot advance it before the simulated stop.
    const prompt = scriptPrompt(
      1,
      'store("count",(load("count")??0)+1);return "queued"',
      ` please clone and inspect ${url}`,
    )
    analysisPrompt(prompt, 'return await tools.read({path:"demo/src/main.txt"})')
    await send(id, 1, prompt)
    assert.equal((await delivered(id, 1)).text, "GIT_ANALYZE")
    for (const updateId of [1, 3]) {
      const chat = await session(id)
      for (let i = 0; i < 100 && !(await chat.drained()); i++) await wait(10)
      assert.ok(await chat.drained())
      const model = await (await access()).modelForChat(id)
      const dir = updateId === 1 ? "/workspace/demo" : "/workspace/other"
      const text = updateId === 1 ? prompt : clonePrompt(updateId)
      await chat.seedGit(
        { updateId, target: { chatId: id, messageId: updateId }, model, text },
        { url: `${url}.git`, dir },
        "deciding",
      )
      const offset = requests.length
      serve()
      await restart(state, {}, "workspace-seed")
      const check = scriptPrompt(updateId + 1, 'return load("count")')
      await send(id, updateId + 1, check)
      assert.equal(output((await delivered(id, updateId + 1)).text), 1)
      const answer = replies(id, updateId).at(-1).text
      cloned(answer, dir)
      if (updateId === 1) {
        assert.match(answer, /Bluebird entry/)
        assert.deepEqual(prompts(offset), [`Git analysis: ${prompt}`, check])
      } else {
        assert.match(answer, /未進行分析/)
        assert.deepEqual(prompts(offset), [check])
      }
      assert.deepEqual(traffic, transfer)
    }
  })

  test("Git: a restart after Pi inspected the repository reuses its completed analysis", async () => {
    const state = "workspace-gate"
    const id = 8136
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    serve()
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` inspect ${url} after cloning`)
    analysisPrompt(prompt, '/* hold */ return await tools.read({path:"demo/src/main.txt"})')
    const offset = requests.length
    const chat = await session(id)
    let snapshot
    await duringScript(
      () => send(id, 1, prompt),
      async () => {
        snapshot = await chat.captureGit()
        const { job } = JSON.parse(snapshot)
        assert.equal(job.phase, "published")
        assert.equal(job.inspected, true)
      },
    )
    const reply = (await delivered(id, 1)).text
    assert.match(reply, /Bluebird entry/)
    for (let i = 0; i < 100 && !(await chat.drained()); i++) await wait(10)
    assert.ok(await chat.drained())
    await chat.restoreAnalysis(snapshot)
    await restart(state)
    await send(id, 2, "continue")
    await delivered(id, 2)
    assert.deepEqual(
      replies(id, 1).map((r) => r.text),
      [reply, reply],
    )
    assert.deepEqual(prompts(offset), [prompt, `Git analysis: ${prompt}`, "continue"])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: a failed analysis keeps the checkout and is not retried on delivery", async () => {
    const id = 8125
    await setup("git-no-analysis", id)
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone \`${url}\`，入口在哪？`)
    analysisPrompt(prompt, '/* unsupported */ return await tools.read({path:"demo/src/main.txt"})')
    const offset = requests.length
    rejectDelivery()
    await send(id, 1, prompt)
    const { text } = await delivered(id, 1)
    cloned(text)
    assert.match(text, /未能完成分析/)
    assert.deepEqual(prompts(offset), [prompt, `Git analysis: ${prompt}`])
    assert.match(
      await run(id, 2, 'return await tools.read({path:"demo/src/main.txt"})'),
      /Bluebird entry/,
    )
    assert.deepEqual(traffic, transfer)
  })

  test("Git: group topics share local edits, status, diff and shallow history across reset and restart", async () => {
    const id = -8102
    const state = "git-topics"
    const args = { url: `${url}.git`, dir: "/workspace/site", depth: 1 }
    await setup(state, id)
    await admin(8103, "approve")
    const offset = requests.length
    cloned(await clone(id, 1, args, 7), args.dir)
    assert.equal(prompts(offset).length, 1)
    await modelSettings(glm)
    const edit = await run(
      id,
      2,
      `const dir="/workspace/site"
       const before=JSON.parse(await tools.git_status({dir}))
       await tools.edit({path:dir+"/README.md",edits:[{oldText:"Original",newText:"Modified"}]})
       await tools.write({path:dir+"/draft.txt",content:"Untracked note"})
       return [before.clean,before.files.length,await tools.git_diff({dir,path:"README.md"})]`,
      "",
      9,
    )
    const [clean, count, patch] = output(edit)
    assert.deepEqual([clean, count], [true, 0])
    assert.match(patch, /-\s*Original line/)
    assert.match(patch, /\+\s*Modified line/)
    assert.equal(requests.at(-1).model, glm.modelId)
    assert.ok(await send(id, 3, "/reset@RiseBot"))
    await restart(state)
    await modelSettings(gemma)
    const inspect = await run(
      id,
      4,
      `const dir="/workspace/site"
       return {status:JSON.parse(await tools.git_status({dir})),diff:await tools.git_diff({dir}),
         branch:JSON.parse(await tools.git_branch({dir})),log:JSON.parse(await tools.git_log({dir}))}`,
    )
    const { status, diff, branch, log } = output(inspect)
    assert.equal(status.clean, false)
    assert.deepEqual(status.files.map((f) => f.path).sort(), ["README.md", "draft.txt"])
    assert.match(diff, /\+\s*Modified line/)
    assert.doesNotMatch(diff, /draft\.txt|Untracked note/)
    assert.equal(branch.current, "main")
    assert.deepEqual(branch.branches, ["main"])
    assert.equal(log.shallow, true)
    assert.equal(log.commits.length, 1)
    const [{ oid, title }] = log.commits
    assert.ok(oid.length >= 7 && project.head.startsWith(oid))
    assert.equal(title, "Fixture tip")
    const other = await run(
      8103,
      5,
      `${requireDenied}
       await denied("git_status",{dir:"/workspace/site"})
       return JSON.parse(await tools.ls({path:"/workspace"})).count`,
    )
    assert.equal(output(other), 0)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: discovery can outlive the ten-second sandbox deadline", {
    timeout: 25000,
  }, async () => {
    const id = 8104
    await setup("git-slow", id)
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone ${url}`)
    await duringTransfer(
      () => send(id, 1, prompt),
      async () => {
        await send(id, 1, prompt)
        await wait(10200)
        assert.equal(replies(id, 1).length, 0)
      },
    )
    cloned((await delivered(id, 1)).text)
    assert.match(
      await run(id, 2, 'return await tools.read({path:"demo/src/main.txt"})'),
      /Bluebird entry/,
    )
    assert.equal(replies(id, 1).length, 1)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: reset, pause or revoke during discovery prevents POST, publication and stale replies", {
    timeout: 25000,
  }, async () => {
    await restart("git-cancel")
    for (const [i, action] of ["reset", "pause", "revoke"].entries()) {
      const id = 8110 + i
      await admin(id, "approve")
      const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone ${url}`)
      await duringTransfer(
        () => send(id, 1, prompt),
        async () => {
          if (action === "reset") await send(id, 2, "/reset")
          else {
            await admin(id, action)
            await admin(id, action === "pause" ? "resume" : "approve")
          }
        },
      )
      await empty(id, 3)
      assert.deepEqual(traffic, [refs], action)
      assert.equal(replies(id, 1).length, 0, action)
    }
  })

  test("Git: recheck after POST and do not publish under a new grant", async () => {
    const id = 8134
    await setup("git-publish", id)
    await duringTransfer(
      () => send(id, 1, clonePrompt(1)),
      async () => {
        await admin(id, "pause")
        await admin(id, "resume")
      },
      "POST",
    )
    await empty(id, 2)
    assert.deepEqual(traffic, transfer)
    assert.equal(replies(id, 1).length, 0)
  })

  test("Git: reset during read-only analysis suppresses the answer but keeps the working tree", async () => {
    const id = 8135
    await setup("workspace-gate", id)
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone ${url} then inspect`)
    analysisPrompt(prompt, '/* hold */ return await tools.read({path:"demo/src/main.txt"})')
    await duringScript(
      () => send(id, 1, prompt),
      () => send(id, 2, "/reset"),
    )
    assert.match(
      await run(id, 3, 'return await tools.read({path:"demo/src/main.txt"})'),
      /Bluebird entry/,
    )
    assert.deepEqual(traffic, transfer)
    assert.equal(replies(id, 1).length, 0)
  })

  test("Git: only an explicit public HTTPS repository and a new top-level directory are accepted", async () => {
    const id = 8120
    await setup("git-input", id)
    const other = "https://github.com/rise-fixtures/unmentioned"
    const invalid = [
      { url: other },
      { url: "http://github.com/rise-fixtures/demo" },
      { url: "https://example.org/rise-fixtures/demo" },
      { url: "https://user@github.com/rise-fixtures/demo" },
      { url: "https://github.com:8443/rise-fixtures/demo" },
      { url: `${url}?ref=main` },
      { url: `${url}#readme` },
      { url: `${url}/tree/main` },
      { url, dir: "/workspace/../escape" },
      { url, dir: "/workspace/demo/nested" },
      { url, depth: 2 },
      { url, headers: { "X-Custom": "no" } },
    ]
    async function rejected(update, args) {
      const code = `return tools.git_clone(${JSON.stringify(args)}).then(()=>false,()=>true)`
      const suffix = ` clone ${args.url === other ? url : args.url}`
      assert.equal(output(await run(id, update, code, suffix)), true, JSON.stringify(args))
    }
    for (const [i, args] of invalid.entries()) await rejected(i + 1, args)
    for (const [i, suffix] of ["?ref=main", ".git?token=test", "#readme", "/tree/main"].entries()) {
      assert.equal(
        output(
          await run(
            id,
            15 + i,
            `${requireDenied}
        await denied("git_clone",{url:"${url}"})
        return true`,
            ` clone ${url}${suffix}`,
          ),
        ),
        true,
      )
    }
    assert.deepEqual(traffic, [])
    cloned(await clone(id, 20))
    await rejected(21, { url })
    assert.deepEqual(traffic, transfer)
  })

  test("Git: thrown and interrupted scripts discard clone reservations before network access", async () => {
    const id = 8121
    await setup("workspace-gate", id)
    for (const [i, code] of [
      `${cloneCall()}; throw Error("stop")`,
      `/* interrupt */ await tools.ls({path:"/workspace"}); ${cloneCall()}`,
    ].entries()) {
      assert.match(await run(id, i + 1, code, ` clone ${url}`), /Script failed/)
    }
    assert.deepEqual(traffic, [])
    assert.match(
      await run(
        id,
        3,
        `// @options: {"timeout_ms": 250}\n${cloneCall()};while(true){}`,
        ` clone ${url}`,
      ),
      /Script failed/,
    )
    assert.deepEqual(traffic, [])
    const call = `tools.git_clone({url:"${url}"})`
    cloned(
      await run(
        id,
        4,
        `const results=await Promise.allSettled([${call},${call}])
      if (results.filter(r=>r.status==="fulfilled").length!==1) throw Error("wrong count")
      return results.length`,
        ` clone ${url}`,
      ),
    )
    assert.deepEqual(traffic, transfer)
  })

  test("Git: the 120-second clone deadline releases the inbox without another request", async () => {
    const id = 8126
    await setup("git-timeout", id, "workspace-seed")
    await (await session(id)).shortenCloneDeadline()
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone ${url}`)
    await duringTransfer(
      () => send(id, 1, prompt),
      async () => {
        await send(id, 2, "after timeout")
        assert.match((await delivered(id, 1)).text, /未完成/)
        assert.equal((await delivered(id, 2)).text, "Pi says after timeout")
      },
    )
    await empty(id, 3)
    assert.deepEqual(traffic, [refs])
  })

  test("Git: redirects, login challenges and HTTP failures leave no partial checkout", async () => {
    const id = 8122
    await setup("git-http", id)
    for (const [i, [method, status, headers]] of [
      ["GET", 302, { Location: `${url}-moved.git/info/refs?service=git-upload-pack` }],
      ["GET", 401, { "WWW-Authenticate": 'Basic realm="fixture"' }],
      ["GET", 404],
      ["POST", 503],
    ].entries()) {
      serve(async (request) => {
        const normal = await project.respond(request)
        return request.method === method
          ? new Response("upstream marker", { status, headers })
          : normal
      })
      const reply = await clone(id, i + 1)
      assert.doesNotMatch(reply, /upstream marker/)
      assert.ok(!reply.includes(project.head.slice(0, 8)))
      assert.deepEqual(traffic, method === "GET" ? [refs] : transfer, `HTTP ${status}`)
    }
    await empty(id, 5)
  })

  test("Git: symlinks, submodules and oversized blobs fail without occupying the destination", async () => {
    const id = 8123
    await setup("git-trees", id)
    for (const [i, entry] of [
      ["120000", "../outside"],
      ["160000", "submodule"],
      "x".repeat(8 * MiB + 1),
    ].entries()) {
      const repo = repository({ "README.md": "partial", unsafe: entry })
      serve(repo.respond)
      assert.ok(!(await clone(id, i + 1)).includes(repo.head.slice(0, 8)))
      assert.deepEqual(traffic, transfer)
    }
    await empty(id, 4)
    serve()
    cloned(await clone(id, 5))
    assert.deepEqual(traffic, transfer)
  })

  test("Git: reject repeated oversized trees before the first worktree walk", async () => {
    await setup("git-repeated-tree", 8172, "workspace-seed")
    // 8,192 files fit, but their 8,256 parent directories push the tree over 16,384 entries.
    const subtree = Object.fromEntries(
      Array.from({ length: 128 }, (_, i) => [`dir-${i}`, { file: "x" }]),
    )
    const repo = repository(
      Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`d${i}`, subtree])),
    )
    serve(repo.respond)
    const stats = await (await session(8172)).checkoutStats({
      url: `${url}.git`,
      dir: "/workspace/demo",
    })
    assert.equal(stats.files, null)
    assert.equal(stats.rootReads, 0)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: repeated delta-backed files share the same blob read during checkout", async () => {
    await setup("git-repeated-delta", 8173, "workspace-seed")
    const base = Buffer.alloc(8 * MiB, 97)
    const copy = base.subarray(0, 192 * 1024)
    const oid = createHash("sha1").update(`blob ${copy.length}\0`).update(copy).digest("hex")
    const files = {}
    for (let i = 0; i < 40; i++) files[`copy-${i}`] = ["100644", copy, base]
    serve(repository({ base, ...files }).respond)
    const stats = await (await session(8173)).checkoutStats(
      { url: `${url}.git`, dir: "/workspace/demo" },
      oid,
    )
    assert.equal(stats.files, 41, stats.error)
    assert.ok(stats.packedReads > 0 && stats.packedReads <= 2, JSON.stringify(stats))
    assert.deepEqual(stats.changes, [])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: a shared delta tree is resolved before parallel checkout and local status walks", async () => {
    await setup("git-repeated-tree-delta", 8175, "workspace-seed")
    const entries = Array.from({ length: 2048 }, (_, i) => [String(i).padStart(68, "0"), "x"])
    const [a, b, c, d] = [2048, 256, 16, 1].map((n) => Object.fromEntries(entries.slice(0, n)))
    const root = { a, b, c }
    for (let i = 0; i < 1024; i++) root[`shared-${i}`] = d
    const repo = repository(
      root,
      new Map([
        [b, a],
        [c, b],
        [d, c],
      ]),
    )
    const blob = createHash("sha1").update("blob 1\0x").digest()
    const oid = createHash("sha1")
      .update(`tree 96\x00100644 ${entries[0][0]}\0`)
      .update(blob)
      .digest("hex")
    serve(repo.respond)
    const stats = await (await session(8175)).checkoutStats(
      { url: `${url}.git`, dir: "/workspace/demo" },
      oid,
    )
    assert.equal(stats.files, 3344, stats.error)
    assert.ok(stats.packedReads > 0 && stats.packedReads <= 2, JSON.stringify(stats))
    assert.deepEqual(stats.changes, [])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: large files with overlapping name prefixes can span checkout batches", async () => {
    const id = 8174
    await setup("git-prefix-files", id)
    const repo = repository({
      a: Buffer.alloc(4 * MiB, 97),
      "a.bin": Buffer.alloc(4 * MiB, 98),
      "a.bin.md5": "checksum",
      "a.sha1": ["100755", "executable"],
    })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const value = output(
      await run(
        id,
        2,
        `const dir="/workspace/demo"
      return [JSON.parse(await tools.git_status({dir})).clean,
        (await tools.read({path:dir+"/a.bin.md5"})).trim(),
        (await tools.read({path:dir+"/a.sha1"})).trim()]`,
      ),
    )
    assert.deepEqual(value, [true, "checksum", "executable"])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: clone and edit a multi-package repository beyond the old size limits", async () => {
    const id = 8170
    await setup("git-monorepo", id, "workspace-seed")
    const chat = await session(id)
    await chat.setGitUsage(768 * MiB)
    // Exercise the file-count and single-file ceilings together, with over
    // 125 MiB of content and a transfer close to the 24 MiB limit.
    const packages = {}
    for (let i = 0; i < 818; i++) {
      const files = {}
      for (let j = 0; j < 10; j++) files[`file-${j}`] = `${i}/${j}\n${"content\n".repeat(1664)}`
      packages[`pkg-${i}`] = files
    }
    const assets = { large: randomBytes(8 * MiB) }
    for (let i = 0; i < 9; i++) assets[`image-${i}`] = randomBytes(1.5 * MiB)
    const repo = repository({ packages, assets, "README.md": "initial", LICENSE: "test" })
    assert.ok(repo.size > 21 * MiB && repo.size < 24 * MiB && repo.count > 8192)
    serve(repo.respond)
    await send(id, 1, clonePrompt(1))
    cloned((await delivered(id, 1, 125_000)).text, "/workspace/demo", repo)
    const state = await chat.gitState()
    const saved = state.repos.find((r) => r.head === repo.head)
    assert.equal(saved.files, 8192)
    assert.ok(saved.bytes > 125 * MiB + repo.size)
    assert.deepEqual(state.staging, [])
    await restart("git-monorepo")
    const edit = scriptPrompt(
      2,
      `${requireDenied}
      const dir="/workspace/demo"
      await denied("write",{path:"demo/extra",content:"extra"})
      await denied("write",{path:"demo/assets/large",content:"replacement"})
      await tools.write({path:"demo/README.md",content:"fixed"})
      const [status,diff]=await Promise.all([tools.git_status({dir}),tools.git_diff({dir,path:"README.md"})])
      return [await tools.read({path:"demo/packages/pkg-817/file-9",limit:1}),
        JSON.parse(status).files.map(f=>f.path),diff]`,
    )
    assert.equal(await send(id, 2, edit), null)
    const [file, paths, diff] = output((await delivered(id, 2, 15_000)).text)
    assert.match(file, /817\/9/)
    assert.deepEqual(paths, ["README.md"])
    assert.match(diff, /\+fixed/)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: reject excessive transfers and repeated tree entries before publication", async () => {
    const id = 8127
    await setup("git-limits", id)
    for (const [i, limit] of [2 * MiB, 24 * MiB].entries()) {
      let remaining = limit
      serve(async (request) => {
        const response = await project.respond(request)
        const data = new Uint8Array(await response.arrayBuffer())
        remaining -= data.length
        if (i && request.method === "GET") return new Response(data, response)
        // A complete Git reply followed by padding exceeds the limit by one byte.
        // Both responses in the second case fit separately, but not together.
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(data)
            controller.enqueue(new Uint8Array(remaining + 1))
            controller.close()
          },
        })
        return new Response(body, response)
      })
      assert.match(await clone(id, i + 1), /未完成/)
      assert.deepEqual(traffic, i ? transfer : [refs])
    }
    const repeated = (count, value) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`file-${i}`, value]))
    for (const [i, tree] of [
      repeated(8193, "small"),
      { ...repeated(16, "x".repeat(8 * MiB)), extra: "x" },
      { dir: { ".git": { HEAD: "hidden" } } },
      { ["x".repeat(505)]: "long" },
    ].entries()) {
      serve(repository(tree).respond)
      assert.match(await clone(id, 3 + i), /未完成/)
      assert.deepEqual(traffic, transfer)
    }
    await empty(id, 7)
    const repo = repository(repeated(512, "small"))
    serve(repo.respond)
    cloned(await clone(id, 8), "/workspace/demo", repo)
    const changes = await run(
      id,
      9,
      `await tools.write({path:"demo/extra",content:"extra"})
      await tools.write({path:"demo/file-0",content:"fixed"})
      return JSON.parse(await tools.git_status({dir:"/workspace/demo"})).files.map(f=>f.path)`,
    )
    assert.deepEqual(output(changes), ["extra", "file-0"])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: exactly 128 MiB of repeated content fits in a checkout", async () => {
    const id = 8177
    await setup("git-full-checkout", id, "workspace-seed")
    const blob = Buffer.alloc(8 * MiB, 97)
    const repo = repository(
      Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`file-${i}`, blob])),
    )
    serve(repo.respond)
    await send(id, 1, clonePrompt(1))
    cloned((await delivered(id, 1, 35_000)).text, "/workspace/demo", repo)
    const { repos, staging } = await (await session(id)).gitState()
    assert.ok(repos[0].bytes > 128 * MiB) // Git metadata counts toward the chat, not the checkout.
    assert.deepEqual(staging, [])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: workspace grep bounds retained rows across large clones and keeps pagination", async () => {
    const id = 8176
    await setup("git-large-grep", id, "workspace-seed")
    for (let n = 0; n < 3; n++) {
      const files = { "first.txt": "short\n".repeat(40) }
      for (let i = 0; i < 11; i++)
        files[`long-${i}`] = `large-${n}-${i}`.padEnd((i < 2 ? 8 : 4) * MiB, "x")
      const repo = repository(files)
      const dir = `/workspace/repo-${n}`
      serve(repo.respond)
      await send(
        id,
        n + 1,
        scriptPrompt(n + 1, `return ${cloneCall({ url, dir })}`, ` clone ${url}`),
      )
      cloned((await delivered(id, n + 1, 35000)).text, dir, repo)
    }
    const stats = await (await session(id)).grepStats("large-")
    assert.ok(stats.peak > 0 && stats.peak <= 2, JSON.stringify(stats))
    assert.deepEqual(stats.failed, [true, true])
    const result = output(
      await run(
        id,
        4,
        `const args={query:"short",include:"**/first.txt"}
      const a=JSON.parse(await tools.grep(args))
      const b=JSON.parse(await tools.grep({...args,offset:a.nextOffset}))
      return [a.count,a.nextOffset,b.matches[0].line,b.matches[8].path,b.matches[8].line]`,
      ),
    )
    assert.deepEqual(result, [32, 32, 33, "/workspace/repo-1/first.txt", 1])
  })

  test("Git: bound overlapping grep context before serializing cloned lines", async () => {
    const id = 8137
    await setup("git-oversized-grep", id)
    const repo = repository({
      "big.txt": `match${"\u0001".repeat(16000)}\n`.repeat(60),
      "normal.txt": `word${"x".repeat(3000)}\n`.repeat(40),
    })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const result = output(
      await run(
        id,
        2,
        `${requireDenied}
      await denied("grep",{query:"match",path:"demo/big.txt",context:10})
      const args={query:"word",path:"demo/normal.txt",context:1}
      const page=JSON.parse(await tools.grep(args))
      const next=JSON.parse(await tools.grep({...args,offset:page.nextOffset}))
      return [page.count,page.nextOffset,next.matches[0].line]`,
      ),
    )
    assert.ok(result[0] > 0 && result[0] < 32)
    assert.deepEqual(result, [result[0], result[0], result[0] + 1])
    assert.equal(
      output(
        await run(
          id,
          3,
          'return JSON.parse(await tools.git_status({dir:"/workspace/demo"})).clean',
        ),
      ),
      true,
    )
  })

  test("Git: a large .gitignore is tracked, not reparsed for each untracked path", async () => {
    const id = 8138
    await restart("git-ignore", {}, "workspace-seed")
    await admin(id, "approve")
    const repo = repository({
      ".gitignore": `*.tmp\n#${"x".repeat(1024 * 1024 - 7)}`,
      file: "initial",
    })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    await (await session(id)).seedUntracked(256)
    const [paths, offset, diff] = output(
      await run(
        id,
        2,
        `const dir="/workspace/demo"
      await tools.write({path:"demo/file",content:"revised"})
      const status=JSON.parse(await tools.git_status({dir}))
      return [status.files.map(f=>f.path),status.nextOffset,await tools.git_diff({dir})]`,
      ),
    )
    assert.equal(offset, 32)
    assert.ok(paths.some((p) => p.endsWith(".tmp")))
    assert.match(diff, /\+revised/)
    assert.doesNotMatch(diff, /\.tmp|\.gitignore/)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: unsupported index and drive paths cannot enter a checkout or hide local files", async () => {
    const id = 8141
    await setup("git-incompatible-names", id)
    const trees = [
      { "...": "all dots" },
      { "C:": { sub: { "note.txt": "drive" } } },
      { "folder..": { "a.txt": "index" } },
    ]
    for (const [i, tree] of trees.entries()) {
      serve(repository(tree).respond)
      assert.match(await clone(id, i + 1), /未完成/)
      assert.deepEqual(traffic, transfer)
    }
    await empty(id, 4)
    serve()
    cloned(await clone(id, 5))
    const paths = ["...", "C:/sub/note.txt", "nested/a:/note", "folder../a.txt", "nested/.../child"]
    for (const [i, path] of paths.entries()) {
      const result = output(
        await run(
          id,
          6 + i,
          `${requireDenied}
        const dir="/workspace/demo"
        await denied("write",{path:dir+"/${path}",content:"hidden"})
        return [JSON.parse(await tools.git_status({dir})).clean,await tools.git_diff({dir})]`,
        ),
      )
      assert.deepEqual(result, [true, "No tracked changes."])
    }
    assert.deepEqual(traffic, transfer)
  })

  test("Git: unrepresentable names and non-UTF-8 or binary edits leave bytes and counters intact", async () => {
    const id = 8139
    await restart("git-encoding", {}, "workspace-seed")
    await admin(id, "approve")
    const repo = repository({
      legacy: Buffer.from([255, 65, 66, 67]),
      binary: "x\0ABC",
      ".gitignore": "old",
    })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const chat = await session(id)
    const before = JSON.stringify((await chat.gitState()).repos)
    const [clean, diff] = output(
      await run(
        id,
        2,
        `${requireDenied}
      const dir="/workspace/demo"
      for (const name of ["legacy","binary"])
        await denied("edit",{path:"demo/"+name,edits:[{oldText:"ABC",newText:"xyz"}]})
      for (const name of ["notes\\\\draft.txt","notes\\\\files/file",".Git/config"])
        await denied("write",{path:"demo/"+name,content:"data"})
      return [JSON.parse(await tools.git_status({dir})).clean,await tools.git_diff({dir})]`,
      ),
    )
    assert.equal(clean, true)
    assert.equal(diff, "No tracked changes.")
    assert.equal(JSON.stringify((await chat.gitState()).repos), before)
    assert.match(
      await run(
        id,
        3,
        `await tools.edit({path:"demo/.gitignore",edits:[{oldText:"old",newText:"new"}]})
        return await tools.git_diff({dir:"/workspace/demo"})`,
      ),
      /\+new/,
    )
    assert.deepEqual(traffic, transfer)
  })

  test("Git: diff reports added and removed UTF-8 BOMs alone and with other edits", async () => {
    const id = 8144
    await setup("git-bom-diff", id)
    const repo = repository({ "old.txt": "\uFEFFsame", "plain.txt": "same", "other.txt": "before" })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const [old, plain, both] = output(
      await run(
        id,
        2,
        `const dir="/workspace/demo"
      await tools.write({path:"demo/old.txt",content:"same"})
      await tools.write({path:"demo/plain.txt",content:"\\uFEFFsame"})
      await tools.write({path:"demo/other.txt",content:"after"})
      return [await tools.git_diff({dir,path:"old.txt"}),await tools.git_diff({dir,path:"plain.txt"}),await tools.git_diff({dir})]`,
      ),
    )
    assert.equal(old, 'UTF-8 BOM removed: "old.txt"')
    assert.equal(plain, 'UTF-8 BOM added: "plain.txt"')
    assert.ok(both.includes(old) && both.includes(plain))
    assert.match(both, /\+after/)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: status rehashes only touched files and still detects same-size edits", async () => {
    const id = 8145
    const state = "git-index"
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    const repo = repository(
      Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`file-${i}`, "same"])),
    )
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const chat = await session(id)
    const clean = JSON.parse(await chat.statusReads())
    assert.deepEqual(clean.reads, [])
    assert.deepEqual(clean.changes, [])
    await assert.rejects(chat.failManagedWrite(), /Simulated write failure/)
    assert.deepEqual(JSON.parse(await chat.statusReads()), clean)
    assert.equal(
      output(
        await run(
          id,
          2,
          `await tools.write({path:"demo/file-5",content:"else"})
      return JSON.parse(await tools.git_status({dir:"/workspace/demo"})).clean`,
        ),
      ),
      false,
    )
    await restart(state, {}, "workspace-seed")
    const { reads, changes, ino } = JSON.parse(await (await session(id)).statusReads(clean.mtimeMs))
    assert.notEqual(ino, clean.ino)
    assert.deepEqual(reads, ["file-5"])
    assert.deepEqual(
      changes.map((c) => c.path),
      ["file-5"],
    )
    assert.deepEqual(traffic, transfer)
  })

  test("Git: status pagination, binary and large diffs, and LFS pointers stay local", async () => {
    const id = 8128
    await setup("git-status", id)
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"1".repeat(64)}\nsize 1500000\n`
    const repo = repository({ image: "x\0y", long: "a".repeat(20000), picture: pointer })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    assert.equal(
      output(
        await run(
          id,
          2,
          `await tools.write({path:"demo/image",content:"hello"})
        await tools.write({path:"demo/long",content:"b".repeat(20000)})
        return [await tools.read({path:"demo/picture"})]`,
        ),
      )[0],
      pointer.trimEnd(),
    )
    for (let i = 0; i < 2; i++)
      await run(
        id,
        3 + i,
        `for(let n=0;n<16;n++)await tools.write({path:"demo/page-${i}-"+n,content:"."})`,
      )
    const result = output(
      await run(
        id,
        5,
        `const dir="/workspace/demo"
      const a=JSON.parse(await tools.git_status({dir}))
      const b=JSON.parse(await tools.git_status({dir,offset:a.nextOffset}))
      const c=JSON.parse(await tools.git_status({dir,offset:100}))
      return [a.clean,b.clean,c.clean,a.nextOffset,b.nextOffset,new Set([...a.files,...b.files].map(f=>f.path)).size,
        await tools.git_diff({dir,path:"image"}),await tools.git_diff({dir,path:"long"})]`,
      ),
    )
    assert.deepEqual(result.slice(0, 6), [false, false, false, 32, null, 34])
    for (const diff of result.slice(6)) assert.match(diff, /too large or binary/)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: an older granted job cannot gain Git; fake metadata is not managed", async () => {
    const id = 8129
    const state = "git-upgrade"
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    serve()
    const model = await (await access()).modelForChat(id)
    assert.ok(model.grant)
    const prompt = scriptPrompt(1, `return ALL_TOOLS.map(t=>t.name).sort()`, ` clone ${url}`)
    await (await session(id)).queueLegacy({
      updateId: 1,
      target: { chatId: id, messageId: 1 },
      model,
      text: prompt,
    })
    await restart(state)
    const tools = await run(id, 2, 'return await api("git_clone", "git_diff")')
    assert.match(tools, /GitHub/)
    assert.match(tools, /HEAD/)
    assert.deepEqual(output((await delivered(id, 1)).text), [
      "edit",
      "find",
      "grep",
      "ls",
      "read",
      "write",
    ])
    assert.equal(
      output(
        await run(
          id,
          3,
          `${requireDenied}
       await tools.write({path:"demo/.git/HEAD",content:"fake"})
       await denied("git_status",{dir:"/workspace/demo"})
       await denied("git_clone",{url:"${url}"})
       return [await tools.read({path:"demo/.git/HEAD"})]`,
          ` clone ${url}`,
        ),
      )[0],
      "fake",
    )
    assert.deepEqual(traffic, [])
  })

  test("Git: reboot during download or after atomic publish does not repeat a clone or lose edits", async () => {
    const id = 8130
    const state = "git-recovery"
    const request = { url: `${url}.git`, dir: "/workspace/demo" }
    await restart(state, {}, "workspace-seed")
    await admin(id, "approve")
    serve()
    const seed = async (n, phase) => {
      const model = await (await access()).modelForChat(id)
      const chat = await session(id)
      for (let i = 0; i < 100 && !(await chat.drained()); i++) await wait(10)
      assert.ok(await chat.drained())
      const text = scriptPrompt(n, `return ${cloneCall()}`, ` clone ${url}`)
      await chat.seedGit(
        { updateId: n, target: { chatId: id, messageId: n }, model, text },
        request,
        phase,
      )
      const before = JSON.parse(JSON.stringify(await chat.gitState()))
      assert.equal(before.phase, phase)
      assert.equal(before.staging.length, phase === "downloading" ? 1 : 0)
      await restart(state, {}, "workspace-seed")
      await send(id, n, text)
      await send(id, n + 1, "continue")
      assert.equal((await delivered(id, n + 1)).text, "Pi says continue")
      const after = await (await session(id)).gitState()
      assert.deepEqual(after.staging, [])
      assert.equal(after.phase, undefined)
      assert.deepEqual(after.repos, before.repos)
      return (await delivered(id, n)).text
    }
    await run(id, 1, 'store("owner","old");await tools.write({path:"original",content:"prior"})')
    assert.match(await seed(2, "downloading"), /中斷/)
    assert.equal(
      output(
        await run(
          id,
          4,
          `${requireDenied}
      await denied("git_clone",{url:"${url}",dir:"/workspace/empty"})
      return JSON.parse(await tools.ls({path:"empty"})).count`,
          ` clone ${url}`,
        ),
      ),
      0,
    )
    assert.deepEqual(traffic, [])
    cloned(await clone(id, 5))
    const repo = { ...(await (await session(id)).gitState()).repos[0] }
    assert.equal(repo.files, 2)
    assert.equal(repo.head, project.head)
    await run(id, 6, 'await tools.write({path:"demo/README.md",content:"Original line!!\\n"})')
    cloned(await seed(7, "published"))
    const [after] = (await (await session(id)).gitState()).repos
    assert.deepEqual(after, { ...repo, bytes: repo.bytes + 2 })
    const [file, owner, diff] = output(
      await run(
        id,
        9,
        'return [await tools.read({path:"original"}),load("owner"),await tools.git_diff({dir:"/workspace/demo"})]',
      ),
    )
    assert.deepEqual([file, owner], ["prior", "old"])
    assert.match(diff, /Original line!!/)
    assert.deepEqual(traffic, transfer)
  })

  test("Git: the chat budget covers staging, all destinations and later writes", async () => {
    const id = 8131
    await restart("git-budget", {}, "workspace-seed")
    await admin(id, "approve")
    serve()
    const chat = await session(id)
    await chat.setGitUsage(GiB - 1)
    assert.match(await clone(id, 1), /未完成/)
    await empty(id, 2)
    assert.deepEqual((await chat.gitState()).staging, [])
    await chat.setGitUsage(0)
    serve()
    cloned(await clone(id, 3))
    const repo = (await chat.gitState()).repos.find((r) => r.head === project.head)
    await chat.setGitUsage(GiB - repo.bytes - 1)
    assert.equal(
      output(
        await run(
          id,
          4,
          `${requireDenied}
        await denied("write",{path:"demo/unwanted/new",content:"xx"})
        await denied("ls",{path:"demo/unwanted"})
        await tools.write({path:"demo/new",content:"x"})
        await denied("write",{path:"demo/new",content:"xx"})
        return [await tools.read({path:"demo/new"})]`,
        ),
      )[0],
      "x",
    )
    assert.equal(
      (await chat.gitState()).repos.reduce((sum, r) => sum + r.bytes, 0),
      GiB,
    )
    assert.deepEqual(traffic, transfer)
  })

  test("Git: a BOM must not hide an oversized source line, even on a continuation", async () => {
    const id = 8142
    await setup("git-bom", id)
    const oversized = `\uFEFF${"x".repeat(40000)}`
    const repo = repository({
      "large.txt": oversized,
      "pages.txt": `first\n${oversized}\nlast`,
      "boundary.txt": `\uFEFF${"x".repeat(32765)}`,
    })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const result = output(
      await run(
        id,
        2,
        `${requireDenied}
      await denied("read",{path:"demo/large.txt"})
      const path="demo/pages.txt"
      const first=JSON.parse(await tools.read({path}))
      await denied("read",{path,offset:first.nextOffset,byteOffset:first.nextByteOffset})
      const last=JSON.parse(await tools.read({path,offset:3}))
      return [first.content,first.nextOffset,last.content,(await tools.read({path:"demo/boundary.txt"})).length]`,
      ),
    )
    assert.deepEqual(result, ["first", 2, "last", 32765])
    assert.deepEqual(traffic, transfer)
  })

  test("Git: page large UTF-8 files without truncation and hide managed .git metadata", async () => {
    const id = 8124
    await setup("git-files", id)
    const row = `${"漢字".repeat(8)}\n`
    const repo = repository({
      "guide.txt": `${row.repeat(800)}end`,
      "README.md": "refs/heads/main",
    })
    serve(repo.respond)
    cloned(await clone(id, 1), "/workspace/demo", repo)
    const read = await run(
      id,
      2,
      `${requireDenied}
       const path="/workspace/demo/guide.txt"
       await denied("write",{path,content:"short"})
       await denied("edit",{path,edits:[{oldText:"end",newText:"changed"}]})
       const page=JSON.parse(await tools.read({path,limit:500}))
       const rest=JSON.parse(await tools.read({path,offset:page.nextOffset,byteOffset:page.nextByteOffset}))
       return page.content+"\\n"+rest.content === ${JSON.stringify(row)}.repeat(800)+"end"`,
    )
    assert.equal(output(read), true)
    const visible = await run(
      id,
      3,
      `${requireDenied}
       const dir="/workspace/demo", path=dir+"/.git/HEAD"
       await denied("read",{path})
       await denied("edit",{path,edits:[{oldText:"main",newText:"other"}]})
       await denied("write",{path:"demo/.git/config",content:"bad"})
       for (const [name,options] of [["ls",{}],["find",{pattern:"**"}],["grep",{query:"main"}]])
         await denied(name,{...options,path:"demo/./.git"})
       const pages=await Promise.all([0,1,2].map(offset=>tools.ls({path:dir,limit:1,offset})))
       const names=pages.flatMap(p=>JSON.parse(p).entries.map(e=>e.name))
       if (JSON.parse(await tools.find({path:dir,pattern:".git/**",exclude:["guide.txt"]})).count ||
           JSON.parse(await tools.grep({query:"refs/heads/main",exclude:"demo/README.md"})).count) throw Error("metadata")
       const files=JSON.parse(await tools.find({pattern:"**/*"})).entries.map(e=>e.path)
       const hits=JSON.parse(await tools.grep({query:"refs/heads/main"})).matches.map(e=>e.path)
       return {names,files,hits}`,
    )
    const { names, files, hits } = output(visible)
    assert.deepEqual(names.sort(), ["README.md", "guide.txt"])
    assert.ok(files.includes("/workspace/demo/guide.txt"))
    assert.ok(files.every((path) => !path.includes("/.git")))
    assert.deepEqual(hits, ["/workspace/demo/README.md"])
    assert.deepEqual(traffic, transfer)
  })
}
