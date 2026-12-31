import assert from "node:assert/strict"
import { test } from "node:test"
import { setTimeout as wait } from "node:timers/promises"
import { repository } from "./git-server.mjs"
import { analysisPrompt, duringScript, scriptPrompt } from "./workspace.mjs"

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
}) {
  async function setup(state, id) {
    await restart(state)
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
    await (await access()).holdGitConfirmation(id)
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
        await assert.rejects(
          chat.stopBeforeConfirmation(),
          /Interrupted before Git confirmation|reset|disconnected/i,
        )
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

  test("Git: the 30-second download deadline releases the inbox without another request", {
    timeout: 42000,
  }, async () => {
    const id = 8126
    await setup("git-timeout", id)
    const prompt = scriptPrompt(1, `return ${cloneCall()}`, ` clone ${url}`)
    await duringTransfer(
      () => send(id, 1, prompt),
      async () => {
        await send(id, 2, "after timeout")
        await wait(30100)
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
      "x".repeat(1024 * 1024 + 1),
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

  test("Git: reject excessive transfers and repeated tree entries before publication", async () => {
    const id = 8127
    await setup("git-limits", id)
    for (const [i, bytes] of [512 * 1024 + 1, 4 * 1024 * 1024].entries()) {
      serve(async (request) => {
        const response = await project.respond(request)
        return request.method === (i ? "POST" : "GET")
          ? new Response(new Uint8Array(bytes), { headers: response.headers })
          : response
      })
      assert.match(await clone(id, i + 1), /未完成/)
      assert.deepEqual(traffic, i ? transfer : [refs])
    }
    const repeated = (count, value) =>
      Object.fromEntries(Array.from({ length: count }, (_, i) => [`file-${i}`, value]))
    for (const [i, tree] of [
      repeated(513, "small"),
      repeated(9, "x".repeat(1024 * 1024)),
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
    assert.equal(
      output(
        await run(
          id,
          9,
          `${requireDenied}
      await denied("write",{path:"demo/extra",content:"extra"})
      await tools.write({path:"demo/file-0",content:"fixed"})
      return JSON.parse(await tools.git_status({dir:"/workspace/demo"})).files.map(f=>f.path)`,
        ),
      )[0],
      "file-0",
    )
    assert.deepEqual(traffic, transfer)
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
    const max = 64 * 1024 * 1024
    await chat.setGitUsage(max - 1)
    assert.match(await clone(id, 1), /未完成/)
    await empty(id, 2)
    assert.deepEqual((await chat.gitState()).staging, [])
    await chat.setGitUsage(0)
    serve()
    cloned(await clone(id, 3))
    const repo = (await chat.gitState()).repos.find((r) => r.head === project.head)
    await chat.setGitUsage(max - repo.bytes - 1)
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
      max,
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
