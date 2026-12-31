export type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }

export class SecretBox {
  #key?: Uint8Array<ArrayBuffer>

  constructor(hex?: string) {
    if (hex && /^[0-9a-f]{64}$/i.test(hex))
      this.#key = Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
  }

  get available() {
    return !!this.#key
  }

  #cryptoKey() {
    if (!this.#key) throw new Error("Missing encryption key")
    return crypto.subtle.importKey("raw", this.#key, "AES-GCM", false, ["encrypt", "decrypt"])
  }

  async seal(value: string, additionalData: Uint8Array<ArrayBuffer>): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData },
      await this.#cryptoKey(),
      new TextEncoder().encode(value),
    )
    return { iv, data }
  }

  async open({ iv, data }: Sealed, additionalData?: Uint8Array<ArrayBuffer>) {
    const bytes = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData },
      await this.#cryptoKey(),
      data,
    )
    return new TextDecoder().decode(bytes)
  }
}
