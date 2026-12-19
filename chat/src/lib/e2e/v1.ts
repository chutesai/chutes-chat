/**
 * Chutes' E2E v1 wire (the Chutes API's E2E test client, e2ee-proxy lua/e2ee_crypto.lua):
 *
 * - request: (ct, ss) = ML-KEM-768.Encaps(instance key); k = HKDF-SHA256(ss, salt = ct[0:16], info "e2e-req-v1");
 *   blob = ct(1088) ‖ nonce(12) ‖ ChaCha20-Poly1305(k, nonce, gzip(JSON(body + {"e2e_response_pk": b64(pk)}))), no AAD;
 *   a fresh ML-KEM response key pair per request;
 * - non-stream answer: ct'(1088) ‖ nonce ‖ sealed, info "e2e-resp-v1", plaintext gzip of the cord's body;
 * - stream: `e2e_init` = ct', the key HKDF(ss', ct'[0:16], "e2e-stream-v1"); each `e2e` chunk nonce ‖ sealed, the
 *   plaintext the instance's own SSE text.
 *
 * The secret key of the response pair never leaves this module's caller (the page), and nothing is sent unsealed.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { b64decode, b64encode, concat, gunzip, gzip, MAX_PLAINTEXT_BYTES, utf8 } from './bytes'
import {
  loadMlkem,
  MLKEM_CIPHERTEXT_BYTES,
  MLKEM_PUBLIC_KEY_BYTES,
  mlkemDecaps,
  mlkemEncaps,
  mlkemKeypair,
} from './mlkem'

export const NONCE_BYTES = 12
export const TAG_BYTES = 16
export const KEY_BYTES = 32
export const INFO_REQUEST = 'e2e-req-v1'
export const INFO_RESPONSE = 'e2e-resp-v1'
export const INFO_STREAM = 'e2e-stream-v1'
export const RESPONSE_PK_FIELD = 'e2e_response_pk'
/** The smallest request blob: an ML-KEM ciphertext, a nonce and a tag. */
export const MIN_BLOB_BYTES = MLKEM_CIPHERTEXT_BYTES + NONCE_BYTES + TAG_BYTES

export class E2EOpenError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'E2EOpenError'
  }
}

/** HKDF-SHA256 through WebCrypto (RFC 5869). */
export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
    key,
    length * 8,
  )
  return new Uint8Array(bits)
}

/** The v1 key for `info` from an ML-KEM shared secret and its ciphertext (salt: the ciphertext's first 16 bytes). */
export function deriveKey(sharedSecret: Uint8Array, mlkemCiphertext: Uint8Array, info: string): Promise<Uint8Array> {
  return hkdfSha256(sharedSecret, mlkemCiphertext.subarray(0, 16), utf8(info), KEY_BYTES)
}

/** ChaCha20-Poly1305 seal with a fresh nonce: nonce ‖ ciphertext ‖ tag. */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad?: Uint8Array): Uint8Array {
  const nonce = new Uint8Array(NONCE_BYTES)
  crypto.getRandomValues(nonce)
  return concat(nonce, chacha20poly1305(key, nonce, aad).encrypt(plaintext))
}

/** Open nonce ‖ ciphertext ‖ tag; E2EOpenError when it does not authenticate. */
export function open(key: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Uint8Array {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) throw new E2EOpenError('the sealed data is too short')
  try {
    return chacha20poly1305(key, sealed.subarray(0, NONCE_BYTES), aad).decrypt(sealed.subarray(NONCE_BYTES))
  } catch {
    throw new E2EOpenError('the sealed data does not authenticate')
  }
}

/** A listed `e2e_pubkey`: canonical base64 of exactly 1184 bytes. */
export function decodeInstanceKey(e2ePubkey: string): Uint8Array {
  let key: Uint8Array
  try {
    key = b64decode(e2ePubkey)
  } catch {
    throw new Error('the instance key is not canonical base64')
  }
  if (key.length !== MLKEM_PUBLIC_KEY_BYTES) throw new Error('the instance key is not an ML-KEM-768 public key')
  return key
}

/** The one-time key pair an answer is sealed to. Keep it in memory only; `wipe` zeroes the secret key. */
export class ResponseKey {
  readonly publicKey: Uint8Array
  #secretKey: Uint8Array

  /** A fresh pair, or a given one (the known-answer tests). */
  constructor(pair: { publicKey: Uint8Array; secretKey: Uint8Array } = mlkemKeypair()) {
    this.publicKey = pair.publicKey
    this.#secretKey = pair.secretKey
  }

  /** The key `info` derives from the answer's ML-KEM ciphertext. */
  async derive(mlkemCiphertext: Uint8Array, info: string): Promise<Uint8Array> {
    if (mlkemCiphertext.length !== MLKEM_CIPHERTEXT_BYTES) throw new E2EOpenError('the answer has no ML-KEM ciphertext')
    if (this.#secretKey.length === 0) throw new E2EOpenError('the response key was wiped')
    const shared = mlkemDecaps(mlkemCiphertext, this.#secretKey)
    try {
      return await deriveKey(shared, mlkemCiphertext, info)
    } finally {
      shared.fill(0)
    }
  }

  wipe(): void {
    this.#secretKey.fill(0)
    this.#secretKey = new Uint8Array(0)
  }
}

export interface SealedRequest {
  blob: Uint8Array
  responseKey: ResponseKey
}

/**
 * Seal `body` (a JSON object) to the instance's listed key. The body gets `e2e_response_pk`; it must not carry one.
 */
export async function sealRequest(e2ePubkey: string, body: Record<string, unknown>): Promise<SealedRequest> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('the request body is not a JSON object')
  // The ML-KEM module (fetched once, checked against its pin); the answer's key is opened with it too.
  await loadMlkem()
  if (RESPONSE_PK_FIELD in body) throw new Error(`the request body already carries ${RESPONSE_PK_FIELD}`)
  const instanceKey = decodeInstanceKey(e2ePubkey)
  const responseKey = new ResponseKey()
  try {
    const plaintext = await gzip(utf8(JSON.stringify({ ...body, [RESPONSE_PK_FIELD]: b64encode(responseKey.publicKey) })))
    const { ciphertext, sharedSecret } = mlkemEncaps(instanceKey)
    let key: Uint8Array
    try {
      key = await deriveKey(sharedSecret, ciphertext, INFO_REQUEST)
    } finally {
      sharedSecret.fill(0)
    }
    try {
      return { blob: concat(ciphertext, seal(key, plaintext)), responseKey }
    } finally {
      key.fill(0)
    }
  } catch (error) {
    responseKey.wipe()
    throw error
  }
}

/** Open a non-stream answer (or a sealed error detail) under the request's response key: the gunzipped body. */
export async function openResponse(blob: Uint8Array, responseKey: ResponseKey, limit = MAX_PLAINTEXT_BYTES): Promise<Uint8Array> {
  if (blob.length < MIN_BLOB_BYTES) throw new E2EOpenError('the answer is too short to be sealed')
  const key = await responseKey.derive(blob.subarray(0, MLKEM_CIPHERTEXT_BYTES), INFO_RESPONSE)
  let compressed: Uint8Array
  try {
    compressed = open(key, blob.subarray(MLKEM_CIPHERTEXT_BYTES))
  } finally {
    key.fill(0)
  }
  try {
    return await gunzip(compressed, limit)
  } catch (error) {
    if (error instanceof Error && error.name === 'TooLargeError') throw error
    throw new E2EOpenError('the answer is not gzip')
  }
}

/** The stream key from the `e2e_init` value. */
export function openStreamInit(initB64: string, responseKey: ResponseKey): Promise<Uint8Array> {
  let ciphertext: Uint8Array
  try {
    ciphertext = b64decode(initB64)
  } catch {
    throw new E2EOpenError('e2e_init is not base64')
  }
  if (ciphertext.length !== MLKEM_CIPHERTEXT_BYTES) throw new E2EOpenError('e2e_init is not an ML-KEM ciphertext')
  return responseKey.derive(ciphertext, INFO_STREAM)
}

/** Open one `e2e` chunk: its plaintext bytes and its nonce (for the duplicate check). */
export function openStreamChunk(chunkB64: string, streamKey: Uint8Array): { plaintext: Uint8Array; nonce: string } {
  let sealed: Uint8Array
  try {
    sealed = b64decode(chunkB64)
  } catch {
    throw new E2EOpenError('an e2e chunk is not base64')
  }
  const plaintext = open(streamKey, sealed)
  return { plaintext, nonce: b64encode(sealed.subarray(0, NONCE_BYTES)) }
}
