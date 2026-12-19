/**
 * Known answers for the E2E v1 crypto: chutesai/e2ee-proxy's tests/crypto/vectors.json, copied unchanged
 * (testdata/e2ee-proxy-crypto-vectors.json, pinned by sha256 below; e2ee-proxy 0294279, unchanged up to 7d40b48):
 * ML-KEM-768 from kyber-py's derandomized KeyGen/Encaps (incl. implicit rejection), RFC 8439 ChaCha20-Poly1305,
 * RFC 5869 HKDF, and v1 answers and streams sealed to a fixed key. Every value must match byte for byte, through the
 * same WebAssembly module the page loads.
 */
// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { b64decode, fromHex, hex, utf8 } from './bytes'
import { MLKEM_WASM_SHA256 } from './mlkem-pin'
import { loadMlkem, mlkemDecaps, mlkemEncapsDerand, mlkemKeypairDerand, mlkemPublicKeyValid } from './mlkem'
import {
  deriveKey,
  E2EOpenError,
  hkdfSha256,
  INFO_REQUEST,
  open,
  openResponse,
  openStreamChunk,
  openStreamInit,
  ResponseKey,
  sealRequest,
} from './v1'

const VECTORS_PATH = new URL('./testdata/e2ee-proxy-crypto-vectors.json', import.meta.url)
const VECTORS_SHA256 = 'f5bbb2d5abebcc951a6da206b1657e47639ba6bdf86f5907284a200437f2c59e'
const WASM = readFileSync(new URL('./mlkem.wasm', import.meta.url))

interface Vectors {
  mlkem768: Array<Record<'d' | 'z' | 'm' | 'ek' | 'dk' | 'ct' | 'ss' | 'ss_rejected_byte17', string>>
  chacha20poly1305: Array<Record<'name' | 'key' | 'nonce' | 'aad' | 'pt' | 'ct' | 'tag', string>>
  hkdf_sha256: Array<{ name: string; ikm: string; salt: string; info: string; length: number; okm: string }>
  v1: {
    response_sk: string
    response_blob: string
    response_plaintext: string
    stream_init: string
    stream_key: string
    stream_chunks: string[]
    stream_plaintexts: string[]
    instance_pk: string
    instance_sk: string
  }
}

const raw = readFileSync(VECTORS_PATH)
const vectors = JSON.parse(raw.toString('utf8')) as Vectors

beforeAll(async () => {
  await loadMlkem(new Uint8Array(WASM))
})

describe('pins', () => {
  it('the vector file is the pinned copy of e2ee-proxy tests/crypto/vectors.json', () => {
    expect(createHash('sha256').update(raw).digest('hex')).toBe(VECTORS_SHA256)
  })

  it('the module is the pinned build of chat/wasm/mlkem', () => {
    expect(createHash('sha256').update(WASM).digest('hex')).toBe(MLKEM_WASM_SHA256)
  })

  it('loadMlkem refuses other bytes', async () => {
    vi.resetModules()
    const fresh = await import('./mlkem')
    const changed = new Uint8Array(WASM)
    changed[changed.length - 1] ^= 1
    await expect(fresh.loadMlkem(changed)).rejects.toThrow(/not the pinned/)
  })
})

describe('ML-KEM-768', () => {
  it.each(vectors.mlkem768.map((c, i) => [i, c] as const))('case %i: keygen, encaps, decaps, implicit rejection', (_i, c) => {
    const { publicKey, secretKey } = mlkemKeypairDerand(fromHex(c.d), fromHex(c.z))
    expect(hex(publicKey)).toBe(c.ek)
    expect(hex(secretKey)).toBe(c.dk)
    const { ciphertext, sharedSecret } = mlkemEncapsDerand(publicKey, fromHex(c.m))
    expect(hex(ciphertext)).toBe(c.ct)
    expect(hex(sharedSecret)).toBe(c.ss)
    expect(hex(mlkemDecaps(ciphertext, secretKey))).toBe(c.ss)
    const changed = fromHex(c.ct)
    changed[17]! ^= 1
    expect(hex(mlkemDecaps(changed, secretKey))).toBe(c.ss_rejected_byte17)
  })

  it('refuses a public key that fails the modulus check', () => {
    const key = fromHex(vectors.mlkem768[0]!.ek)
    expect(mlkemPublicKeyValid(key)).toBe(true)
    const bad = key.slice()
    bad[0] = 0xff
    bad[1] = 0xff
    expect(mlkemPublicKeyValid(bad)).toBe(false)
    expect(() => mlkemEncapsDerand(bad, new Uint8Array(32))).toThrow(/invalid/)
  })
})

describe('ChaCha20-Poly1305 and HKDF', () => {
  it.each(vectors.chacha20poly1305.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const cipher = chacha20poly1305(fromHex(c.key), fromHex(c.nonce), c.aad ? fromHex(c.aad) : undefined)
    const sealed = cipher.encrypt(fromHex(c.pt))
    expect(hex(sealed)).toBe(c.ct + c.tag)
    const opened = open(fromHex(c.key), fromHex(c.nonce + c.ct + c.tag), c.aad ? fromHex(c.aad) : undefined)
    expect(hex(opened)).toBe(c.pt)
    const tampered = fromHex(c.nonce + c.ct + c.tag)
    tampered[tampered.length - 1]! ^= 1
    expect(() => open(fromHex(c.key), tampered, c.aad ? fromHex(c.aad) : undefined)).toThrow(E2EOpenError)
  })

  it.each(vectors.hkdf_sha256.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    expect(hex(await hkdfSha256(fromHex(c.ikm), fromHex(c.salt), fromHex(c.info), c.length))).toBe(c.okm)
  })
})

describe('E2E v1', () => {
  const responseKey = () => new ResponseKey({ publicKey: new Uint8Array(1184), secretKey: fromHex(vectors.v1.response_sk) })

  it('opens the sealed answer', async () => {
    const body = await openResponse(fromHex(vectors.v1.response_blob), responseKey())
    expect(new TextDecoder().decode(body)).toBe(vectors.v1.response_plaintext)
  })

  it('refuses a changed answer', async () => {
    const blob = fromHex(vectors.v1.response_blob)
    blob[blob.length - 3]! ^= 1
    await expect(openResponse(blob, responseKey())).rejects.toThrow(E2EOpenError)
    await expect(openResponse(blob.subarray(0, 1100), responseKey())).rejects.toThrow(E2EOpenError)
  })

  it('opens the stream: init, then each chunk', async () => {
    const key = await openStreamInit(vectors.v1.stream_init, responseKey())
    expect(hex(key)).toBe(vectors.v1.stream_key)
    vectors.v1.stream_chunks.forEach((chunk, index) => {
      const { plaintext } = openStreamChunk(chunk, key)
      expect(new TextDecoder().decode(plaintext)).toBe(vectors.v1.stream_plaintexts[index])
    })
  })

  it('a wiped response key opens nothing', async () => {
    const key = responseKey()
    key.wipe()
    await expect(openResponse(fromHex(vectors.v1.response_blob), key)).rejects.toThrow(E2EOpenError)
  })

  it('seals a request the instance opens, with the response key inside', async () => {
    const { blob, responseKey: own } = await sealRequest(vectors.v1.instance_pk, { model: 'm', messages: [{ role: 'user', content: 'hé' }] })
    const ct = blob.subarray(0, 1088)
    const shared = mlkemDecaps(ct, fromHex(vectors.v1.instance_sk))
    const key = await deriveKey(shared, ct, INFO_REQUEST)
    const plaintext = open(key, blob.subarray(1088))
    const body = JSON.parse(gunzipSync(plaintext).toString('utf8'))
    expect(body.model).toBe('m')
    expect(body.messages[0].content).toBe('hé')
    expect(b64decode(body.e2e_response_pk)).toEqual(own.publicKey)
    // A fresh key pair and fresh randomness per request.
    const again = await sealRequest(vectors.v1.instance_pk, { model: 'm' })
    expect(hex(again.blob.subarray(0, 32))).not.toBe(hex(blob.subarray(0, 32)))
    expect(again.responseKey.publicKey).not.toEqual(own.publicKey)
  })

  it('refuses a body that already names a response key, or a malformed instance key', async () => {
    await expect(sealRequest(vectors.v1.instance_pk, { e2e_response_pk: 'x' })).rejects.toThrow(/already carries/)
    await expect(sealRequest('AAAA', {})).rejects.toThrow(/ML-KEM-768/)
    await expect(sealRequest(`${vectors.v1.instance_pk} `, {})).rejects.toThrow(/base64/)
    expect(utf8('x')).toEqual(new Uint8Array([120]))
  })
})
