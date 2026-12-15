import { createHash, KeyObject, randomBytes, sign } from "node:crypto"

const encode = (bytes) => bytes.toString("base64url")
const hash = (data) => createHash("sha256").update(data).digest()
const hex = (bytes) => Buffer.from(bytes, "hex")

// A discoverable, synced ES256 credential with none attestation and a zero counter.
export async function passkey(origin) {
  const { privateKey, publicKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )
  const point = Buffer.from(await crypto.subtle.exportKey("raw", publicKey))
  const id = randomBytes(32)
  let userHandle

  function respond(options, { origin: site = origin, rpId, uv = true, counter = 0 } = {}) {
    const create = !!options.user
    if (create) userHandle = options.user.id
    const client = JSON.stringify({
      type: create ? "webauthn.create" : "webauthn.get",
      challenge: options.challenge,
      origin: site,
      crossOrigin: false,
    })
    const flags = 0x19 | (uv ? 0x04 : 0) | (create ? 0x40 : 0)
    const count = Buffer.alloc(4)
    count.writeUInt32BE(counter)
    const data = Buffer.concat([hash(rpId ?? new URL(origin).hostname), Buffer.of(flags), count])
    const response = { clientDataJSON: encode(Buffer.from(client)) }
    if (create) {
      // AAGUID, 2-byte ID length, credential ID, COSE EC2 key (alg -7, P-256, x, y).
      const authData = Buffer.concat([
        data,
        Buffer.alloc(16),
        Buffer.of(0, id.length),
        id,
        hex("a5010203262001215820"),
        point.subarray(1, 33),
        hex("225820"),
        point.subarray(33),
      ])
      // CBOR { fmt: "none", attStmt: {}, authData: bytes }
      response.attestationObject = encode(
        Buffer.concat([
          hex("a363666d74646e6f6e656761747453746d74a068617574684461746158"),
          Buffer.of(authData.length),
          authData,
        ]),
      )
      response.transports = ["internal"]
    } else {
      response.authenticatorData = encode(data)
      response.signature = encode(
        sign("sha256", Buffer.concat([data, hash(client)]), KeyObject.from(privateKey)),
      )
      response.userHandle = userHandle
    }
    return {
      id: encode(id),
      rawId: encode(id),
      type: "public-key",
      response,
      clientExtensionResults: {},
    }
  }

  return { id: encode(id), respond }
}
