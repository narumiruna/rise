import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { deflateSync } from "node:zlib"
import { checkPack } from "../src/agent/git-pack.ts"

const mib = 1024 * 1024

function entry(type, data, base = [], options) {
  const content = Buffer.from(data)
  const header = [(type << 4) | (content.length & 15)]
  for (let size = content.length >>> 4; size; size >>>= 7) {
    header[header.length - 1] |= 128
    header.push(size & 127)
  }
  return Buffer.concat([Buffer.from(header), Buffer.from(base), deflateSync(content, options)])
}

function pack(entries, { magic = "PACK", version = 2, count = entries.length } = {}) {
  const header = Buffer.alloc(12)
  header.write(magic)
  header.writeUInt32BE(version, 4)
  header.writeUInt32BE(count, 8)
  const content = Buffer.concat([header, ...entries])
  return Buffer.concat([content, createHash("sha1").update(content).digest()])
}

function reject(bytes) {
  assert.throws(() => checkPack(bytes), { message: "Invalid or oversized Git pack" })
}

test("Git: pack checks the v2 frame, checksum and exact stream boundaries", () => {
  const entries = [entry(3, ""), entry(3, "abc"), entry(2, "tree"), entry(1, "commit")]
  const bytes = pack(entries)
  const view = new Uint8Array(bytes.length + 2)
  view.set(bytes, 1)
  checkPack(view.subarray(1, -1))
  bytes[bytes.length - 1] ^= 1
  reject(bytes)
  reject(bytes.subarray(0, 31))
  reject(pack(entries, { magic: "pack" }))
  reject(pack(entries, { version: 3 }))
  reject(pack(entries, { count: 3 }))
  reject(pack(entries, { count: 5 }))
  reject(pack([entry(5, "invalid")]))
  reject(pack([Buffer.from([0xb0, 128, 128, 128, 0]), deflateSync("")], { count: 1 }))
  reject(pack([entries[1].subarray(0, -1)]))
  entries[1][0] = 0x34 // Only three bytes inflate.
  reject(pack(entries))
})

test("Git: pack bounds incoming bytes, object count and actual inflated data", () => {
  const empty = entry(3, "")
  checkPack(pack(Array(16384).fill(empty)))
  reject(pack(Array(16385).fill(empty)))
  const full = entry(3, Buffer.alloc(8 * mib))
  checkPack(pack(Array(16).fill(full)))
  reject(pack([...Array(16).fill(full), entry(3, "x")]))
  reject(pack([entry(3, Buffer.alloc(8 * mib + 1))]))
  const stored = entry(3, Buffer.alloc(4 * mib), [], { level: 0 })
  checkPack(pack(Array(5).fill(stored)))
  reject(pack(Array(6).fill(stored)))
  // A small declared size must also cap zlib, even with a valid pack checksum.
  reject(pack([Buffer.concat([Buffer.from([0x31]), deflateSync(Buffer.alloc(mib + 1))])]))
})

test("Git: pack accepts chained OFS and REF deltas with multi-byte sizes and offsets", () => {
  const data = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
  const base = entry(3, data)
  const distance = [128 | ((base.length >> 7) - 1), base.length & 127]
  // Copy 256 bytes, append "!", then use the result as the REF base.
  const ofs = entry(6, [128, 2, 129, 2, 0xa0, 1, 1, 33], distance)
  const id = createHash("sha1").update("blob 257\0").update(data).update("!").digest()
  const ref = entry(7, [129, 2, 2, 0x91, 255, 2], id)
  checkPack(pack([base, ofs, ref]))
  reject(pack([base, entry(6, [128, 2, 1, 1, 33], [1])]))
  reject(pack([base, entry(6, [1, 1, 1, 33], distance)]))
})

test("Git: pack accounts for delta targets and checks copy and literal sizes", () => {
  const data = Buffer.alloc(65536)
  const base = entry(3, data)
  const id = createHash("sha1").update("blob 65536\0").update(data).digest()
  const delta = (body) => entry(7, [128, 128, 4, ...body], id)
  const copies = Array(128).fill(0x80) // Each copy with no length produces 64 KiB.
  const full = delta([128, 128, 128, 4, ...copies])
  const entries = [base, ...Array(15).fill(full)]
  // Each delta consumes eight MiB plus its two sizes and the copy opcodes.
  const remaining = 8 * mib - data.length - 15 * (7 + copies.length)
  checkPack(pack([...entries, entry(3, Buffer.alloc(remaining))]))
  reject(pack([...entries, entry(3, Buffer.alloc(remaining + 1))]))
  reject(pack([base, delta([129, 128, 128, 4, ...copies, 1, 33])]))
  reject(pack([base, delta([1, 0x80])]))
  reject(pack([base, delta([128, 128, 4, 0x81, 1])]))
  reject(pack([base, delta([1, 1])]))
  reject(pack([base, delta([0])]))
  reject(pack([base, delta([128])]))
})
