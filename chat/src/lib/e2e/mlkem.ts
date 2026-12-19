/**
 * ML-KEM-768 (FIPS 203) from the vendored mlkem-native, compiled to WebAssembly (chat/wasm/mlkem). The module is
 * fetched from this origin, checked against its pinned sha256 (mlkem-pin.ts) before it is compiled, and has no
 * imports. Randomness comes from crypto.getRandomValues and is passed in, so the module only runs FIPS 203's
 * deterministic algorithms; the known-answer tests call the same entry points with fixed seeds.
 */

import { hex, sha256 } from './bytes'
import { MLKEM_WASM_SHA256 } from './mlkem-pin'

export const MLKEM_PUBLIC_KEY_BYTES = 1184
export const MLKEM_SECRET_KEY_BYTES = 2400
export const MLKEM_CIPHERTEXT_BYTES = 1088
export const MLKEM_SHARED_SECRET_BYTES = 32

interface Exports {
  memory: WebAssembly.Memory
  mlkem_pk(): number
  mlkem_sk(): number
  mlkem_ct(): number
  mlkem_ss(): number
  mlkem_coins(): number
  mlkem_keypair(): number
  mlkem_enc(): number
  mlkem_dec(): number
  mlkem_wipe(): void
}

let instance: Exports | null = null
let loading: Promise<void> | null = null

async function defaultBytes(): Promise<Uint8Array> {
  const { default: url } = await import('./mlkem.wasm?url')
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`could not load the ML-KEM module (${response.status})`)
  return new Uint8Array(await response.arrayBuffer())
}

/** Load the module once: `bytes` (tests) or the bundled file. Refuses bytes that are not the pinned module. */
export function loadMlkem(bytes?: Uint8Array): Promise<void> {
  if (instance) return Promise.resolve()
  loading ??= (async () => {
    const source = bytes ?? await defaultBytes()
    const digest = hex(await sha256(source))
    if (digest !== MLKEM_WASM_SHA256) throw new Error(`the ML-KEM module is ${digest}, not the pinned ${MLKEM_WASM_SHA256}`)
    const { instance: created } = await WebAssembly.instantiate(source as BufferSource, {})
    instance = created.exports as unknown as Exports
  })().catch((error) => {
    loading = null
    throw error
  })
  return loading
}

function wasm(): Exports {
  if (!instance) throw new Error('the ML-KEM module is not loaded (loadMlkem)')
  return instance
}

function write(ptr: number, bytes: Uint8Array): void {
  new Uint8Array(wasm().memory.buffer, ptr, bytes.length).set(bytes)
}

function read(ptr: number, length: number): Uint8Array {
  return new Uint8Array(wasm().memory.buffer, ptr, length).slice()
}

function random(length: number): Uint8Array {
  const out = new Uint8Array(length)
  crypto.getRandomValues(out)
  return out
}

/** KeyGen_internal(d, z): FIPS 203's deterministic key generation. */
export function mlkemKeypairDerand(d: Uint8Array, z: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  if (d.length !== 32 || z.length !== 32) throw new Error('ML-KEM seeds are 32 bytes')
  const m = wasm()
  try {
    write(m.mlkem_coins(), d)
    write(m.mlkem_coins() + 32, z)
    if (m.mlkem_keypair() !== 0) throw new Error('ML-KEM key generation failed')
    return { publicKey: read(m.mlkem_pk(), MLKEM_PUBLIC_KEY_BYTES), secretKey: read(m.mlkem_sk(), MLKEM_SECRET_KEY_BYTES) }
  } finally {
    m.mlkem_wipe()
  }
}

/** Encaps_internal(ek, m): ciphertext and shared secret for `publicKey` with the randomness `coins`. */
export function mlkemEncapsDerand(publicKey: Uint8Array, coins: Uint8Array): { ciphertext: Uint8Array; sharedSecret: Uint8Array } {
  if (publicKey.length !== MLKEM_PUBLIC_KEY_BYTES) throw new Error('an ML-KEM-768 public key is 1184 bytes')
  if (coins.length !== 32) throw new Error('ML-KEM encapsulation randomness is 32 bytes')
  const m = wasm()
  try {
    write(m.mlkem_pk(), publicKey)
    write(m.mlkem_coins(), coins)
    // FIPS 203's input check: a key whose coefficients are not reduced is refused.
    if (m.mlkem_enc() !== 0) throw new Error('the ML-KEM-768 public key is invalid')
    return { ciphertext: read(m.mlkem_ct(), MLKEM_CIPHERTEXT_BYTES), sharedSecret: read(m.mlkem_ss(), MLKEM_SHARED_SECRET_BYTES) }
  } finally {
    m.mlkem_wipe()
  }
}

/** Decaps: the shared secret of `ciphertext` (implicit rejection: a changed ciphertext gives an unrelated secret). */
export function mlkemDecaps(ciphertext: Uint8Array, secretKey: Uint8Array): Uint8Array {
  if (ciphertext.length !== MLKEM_CIPHERTEXT_BYTES) throw new Error('an ML-KEM-768 ciphertext is 1088 bytes')
  if (secretKey.length !== MLKEM_SECRET_KEY_BYTES) throw new Error('an ML-KEM-768 secret key is 2400 bytes')
  const m = wasm()
  try {
    write(m.mlkem_ct(), ciphertext)
    write(m.mlkem_sk(), secretKey)
    if (m.mlkem_dec() !== 0) throw new Error('the ML-KEM-768 secret key is invalid')
    return read(m.mlkem_ss(), MLKEM_SHARED_SECRET_BYTES)
  } finally {
    m.mlkem_wipe()
  }
}

export function mlkemKeypair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const seed = random(64)
  try {
    return mlkemKeypairDerand(seed.subarray(0, 32), seed.subarray(32))
  } finally {
    seed.fill(0)
  }
}

export function mlkemEncaps(publicKey: Uint8Array): { ciphertext: Uint8Array; sharedSecret: Uint8Array } {
  const coins = random(32)
  try {
    return mlkemEncapsDerand(publicKey, coins)
  } finally {
    coins.fill(0)
  }
}

/** The bytes are a well-formed ML-KEM-768 public key (FIPS 203's modulus check), by a trial encapsulation. */
export function mlkemPublicKeyValid(publicKey: Uint8Array): boolean {
  try {
    mlkemEncapsDerand(publicKey, new Uint8Array(32))
    return true
  } catch {
    return false
  }
}

