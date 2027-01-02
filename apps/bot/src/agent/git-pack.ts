import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import { inflateSync } from "node:zlib"

const MiB = 1024 * 1024

// The SDK buffers a complete pack. Check its declared and actual expansion
// before the SDK builds the index or starts writing the working tree.
export const packLimits = {
  bytes: 24 * MiB,
  objects: 16_384,
  objectBytes: 8 * MiB,
  expandedBytes: 128 * MiB,
}

// Object headers share their first byte with the type. Delta sizes use all seven bits.
function readSize(data: Buffer, offset: number, bits = 7) {
  let byte = data.readUInt8(offset++)
  let size = byte & ((1 << bits) - 1)
  for (let place = 1 << bits; byte & 128; place *= 128) {
    if (place > packLimits.objectBytes) throw new Error()
    byte = data.readUInt8(offset++)
    size += (byte & 127) * place
  }
  if (size > packLimits.objectBytes) throw new Error()
  return { size, offset }
}

// Count literals and copies without constructing the target or keeping base objects.
function deltaSize(data: Buffer, baseSize?: number) {
  const source = readSize(data, 0)
  const target = readSize(data, source.offset)
  if (baseSize !== undefined && baseSize !== source.size) throw new Error()
  let offset = target.offset
  if (offset === data.length) throw new Error()
  // A copy opcode specifies which little-endian bytes are present in each argument.
  function argument(mask: number) {
    let value = 0
    for (let place = 1; mask; place *= 256) {
      if (mask & 1) value += data.readUInt8(offset++) * place
      mask >>= 1
    }
    return value
  }
  let size = 0
  while (offset < data.length) {
    const op = data[offset++]
    if (op & 128) {
      const start = argument(op & 15)
      const length = argument((op >> 4) & 7) || 65536
      if (start + length > source.size) throw new Error()
      size += length
    } else {
      if (!op || offset + op > data.length) throw new Error()
      offset += op
      size += op
    }
    if (size > target.size) throw new Error()
  }
  if (size !== target.size) throw new Error()
  return size
}

// Full trees can be read directly. A delta tree needs its own copy before
// the SDK starts walking directories in parallel.
export function checkPack(bytes: Uint8Array): Set<string> {
  try {
    if (bytes.length < 32 || bytes.length > packLimits.bytes) throw new Error()
    const pack = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length - 20)
    const count = pack.readUInt32BE(8)
    if (
      pack.toString("utf8", 0, 4) !== "PACK" ||
      pack.readUInt32BE(4) !== 2 ||
      count > packLimits.objects
    )
      throw new Error()
    if (!createHash("sha1").update(pack).digest().equals(bytes.subarray(-20))) throw new Error()

    const trees = new Set<string>()
    const sizes = new Map<number, number>()
    let remaining = packLimits.expandedBytes
    let offset = 12
    for (let i = 0; i < count; i++) {
      const start = offset
      const type = (pack[start] >> 4) & 7
      if (type === 0 || type === 5) throw new Error()
      const header = readSize(pack, start, 4)
      offset = header.offset
      remaining -= header.size
      if (remaining < 0) throw new Error()

      let baseSize: number | undefined
      if (type === 6) {
        // OFS_DELTA uses a biased, big-endian distance to an earlier object.
        let byte = pack.readUInt8(offset++)
        let distance = byte & 127
        while (byte & 128) {
          byte = pack.readUInt8(offset++)
          distance = (distance + 1) * 128 + (byte & 127)
          if (distance > start) throw new Error()
        }
        baseSize = sizes.get(start - distance)
        if (baseSize === undefined) throw new Error()
      } else if (type === 7) {
        offset += 20 // Git resolves the REF_DELTA base by SHA-1.
      }

      // Node's types omit the info: true return shape. Empty blobs still need a positive limit.
      const { buffer, engine } = inflateSync(pack.subarray(offset), {
        info: true,
        maxOutputLength: Math.max(1, header.size),
      }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
      if (buffer.length !== header.size || !engine.bytesWritten) throw new Error()
      offset += engine.bytesWritten

      // Charge both the inflated instructions and the object they produce.
      let size = header.size
      if (type >= 6) {
        size = deltaSize(buffer, baseSize)
        remaining -= size
        if (remaining < 0) throw new Error()
      }
      if (type === 2)
        trees.add(createHash("sha1").update(`tree ${size}\0`).update(buffer).digest("hex"))
      sizes.set(start, size)
    }
    if (offset !== pack.length) throw new Error()
    return trees
  } catch {
    throw new Error("Invalid or oversized Git pack")
  }
}
