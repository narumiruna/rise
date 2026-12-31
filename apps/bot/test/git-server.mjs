import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { deflateSync } from "node:zlib"

const hash = (data) => createHash("sha1").update(data).digest()
const packet = (data) => {
  const bytes = Buffer.from(data)
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes])
}

// Git smart HTTP v0. Only the tip commit is packed; its parent is beyond depth 1.
export function repository(files = { "README.md": "Rise fixture\n" }, treeBases = new Map()) {
  const objects = new Map()
  const trees = new Map()
  function size(n) {
    const out = []
    while (n >= 128) {
      out.push((n & 127) | 128)
      n >>>= 7
    }
    return [...out, n]
  }
  function object(type, data, base) {
    const content = Buffer.from(data)
    const id = hash(Buffer.concat([Buffer.from(`${type} ${content.length}\0`), content]))
    if (objects.has(id.toString("hex"))) return id
    if (base) {
      // REF_DELTA: copy a prefix of a previously encoded blob or tree.
      const n = content.length
      assert.ok(n > 0 && n <= 0xffffff && base.subarray(0, n).equals(content))
      const copy = Buffer.from([...size(base.length), ...size(n), 0xf0, n, n >>> 8, n >>> 16])
      const ref = object(type, base)
      objects.set(
        id.toString("hex"),
        Buffer.concat([Buffer.from([0x70 | copy.length]), ref, deflateSync(copy)]),
      )
      return id
    }
    const tag = { commit: 1, tree: 2, blob: 3 }[type]
    const header = [(tag << 4) | (content.length & 15)]
    for (let size = content.length >>> 4; size; size >>>= 7) {
      header[header.length - 1] |= 128
      header.push(size & 127)
    }
    objects.set(id.toString("hex"), Buffer.concat([Buffer.from(header), deflateSync(content)]))
    return id
  }
  function tree(entries) {
    const items = []
    for (const name of Object.keys(entries).sort()) {
      const entry = entries[name]
      const [mode, id] = Array.isArray(entry)
        ? [entry[0], object("blob", entry[1], entry[2])]
        : typeof entry === "string" || Buffer.isBuffer(entry)
          ? ["100644", object("blob", entry)]
          : ["40000", tree(entry)]
      items.push(Buffer.from(`${mode} ${name}\0`), id)
    }
    const content = Buffer.concat(items)
    trees.set(entries, content)
    const base = trees.get(treeBases.get(entries))
    if (treeBases.has(entries)) assert.ok(base)
    return object("tree", content, base)
  }
  const root = tree(files).toString("hex")
  const who = "Rise Test <test@example.org> 1700000000 +0000"
  const commit = (parent, title) =>
    `tree ${root}\n${parent}author ${who}\ncommitter ${who}\n\n${title}\n`
  const original = commit("", "First commit")
  const parent = hash(`commit ${original.length}\0${original}`).toString("hex")
  const head = object("commit", commit(`parent ${parent}\n`, "Fixture tip")).toString("hex")
  const header = Buffer.alloc(12)
  header.write("PACK")
  header.writeUInt32BE(2, 4)
  header.writeUInt32BE(objects.size, 8)
  const content = Buffer.concat([header, ...objects.values()])
  const pack = Buffer.concat([content, hash(content)])
  const refs = Buffer.concat([
    packet("# service=git-upload-pack\n"),
    Buffer.from("0000"),
    packet(
      `${head} HEAD\0multi_ack_detailed side-band-64k ofs-delta shallow symref=HEAD:refs/heads/main\n`,
    ),
    packet(`${head} refs/heads/main\n`),
    packet(`${parent} refs/heads/old\n`),
    Buffer.from("0000"),
  ])
  const chunks = [packet(`shallow ${head}\n`), Buffer.from("0000"), packet("NAK\n")]
  for (let i = 0; i < pack.length; i += 60000)
    chunks.push(packet(Buffer.concat([Buffer.from([1]), pack.subarray(i, i + 60000)])))
  const result = Buffer.concat([...chunks, Buffer.from("0000")])
  return {
    head,
    size: pack.length,
    count: objects.size,
    async respond(request) {
      assert.equal(request.headers.get("authorization"), null)
      assert.equal(request.headers.get("cookie"), null)
      const list = request.method === "GET"
      if (list) assert.ok(request.url.endsWith(".git/info/refs?service=git-upload-pack"))
      else {
        assert.equal(request.method, "POST")
        assert.ok(request.url.endsWith(".git/git-upload-pack"))
        const body = await request.text()
        assert.match(body, new RegExp(`want ${head}`))
        assert.match(body, /deepen 1\n/)
        assert.ok(!body.includes(parent))
      }
      return new Response(list ? refs : result, {
        headers: {
          "Content-Type": `application/x-git-upload-pack-${list ? "advertisement" : "result"}`,
        },
      })
    },
  }
}
