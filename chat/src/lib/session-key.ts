/**
 * PIN-derived session key, with a versioned KDF.
 *
 * The session key is KDF(`${chutesUserId}:${pin}`, pin_salt), 32 bytes:
 *   - `pin_kdf` {"alg":"argon2id", m, t, p, v:1} (every PIN this app sets):
 *     Argon2id through hash-wasm (WebAssembly, bundled; the CSP allows
 *     'wasm-unsafe-eval' for it), in a dedicated worker (lib/argon2.ts).
 *     Parameters: lib/pin-kdf.ts.
 *   - no `pin_kdf` (legacy accounts): PBKDF2-SHA256, 200k.
 * It never leaves the browser and is never stored: the server keeps
 * `pin_salt`, `pin_kdf` and an AES-GCM encryption of PIN_TEST_VALUE under
 * the key, so the browser can check a PIN without the server learning
 * anything (zero knowledge). Once the key has unwrapped the DEK, only the
 * DEK is kept (non-extractable, lib/dek-store.ts), so a reload stays
 * unlocked without the PIN-derived key in storage.
 *
 * The session key is the KEK material for the DEK: lib/encryption.ts
 * unwraps it with `${chutesUserId}:${sessionKey.key}`. Changing any of the
 * derivation strings or parameters here makes every existing account
 * undecryptable; the known-answer tests in session-key.test.ts pin them.
 */

import { deriveArgon2id } from './argon2'
import { DEFAULT_PIN_KDF, validatePinKdf, type PinKdfParams } from './pin-kdf'

const PBKDF2_ITERATIONS = 200000
const KEY_LENGTH = 32 // bytes

/** Known plaintext encrypted under the PIN key for zero-knowledge checks. */
export const PIN_TEST_VALUE = 'CHUTES_CHAT_PIN_VERIFY_2026'

/** The PIN-derived key: KEK material, held in memory only for the unlock. */
export interface PinSessionKey {
  /** base64 KDF output; the KEK material, not a message key. */
  key: string
  /** base64 salt used for the derivation (the server's pin_salt). */
  salt: string
  keyType: 'pin'
  chutesUserId: string
  /** The KDF that produced `key`; null = legacy PBKDF2-SHA256 200k. */
  kdf: PinKdfParams | null
}

const bufferToBase64 = (buffer: ArrayBuffer | ArrayBufferLike | Uint8Array): string => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  let binary = ''
  bytes.forEach((b) => {
    binary += String.fromCharCode(b)
  })
  return btoa(binary)
}

const base64ToBytes = (base64: string): Uint8Array => {
  // Accept URL-safe base64 and missing padding.
  let standardBase64 = base64.replace(/-/g, '+').replace(/_/g, '/')
  while (standardBase64.length % 4 !== 0) {
    standardBase64 += '='
  }
  const binary = atob(standardBase64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

async function pbkdf2Key(password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey('raw', password as BufferSource, 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    material,
    KEY_LENGTH * 8,
  )
  return new Uint8Array(bits)
}

async function argon2Key(password: Uint8Array, salt: Uint8Array, kdf: PinKdfParams): Promise<Uint8Array> {
  // In a dedicated worker, so the page stays responsive (lib/argon2.ts).
  return deriveArgon2id(password, salt, { m: kdf.m, t: kdf.t, p: kdf.p }, KEY_LENGTH)
}

/**
 * Derive the session key from the Chutes user id and PIN.
 * - `kdf` null/undefined: legacy PBKDF2-SHA256 200k (accounts without
 *   `pin_kdf`). Without `pinSalt` the salt is SHA-256(lowercased user
 *   id)[0:16] (a legacy fallback; every PIN set through this app supplies
 *   a random salt).
 * - `kdf` given: Argon2id with those parameters (validated: a server can't
 *   hand the browser parameters that are trivially weak or exhaust its
 *   memory).
 */
export async function derivePinSessionKey(
  chutesUserId: string,
  pin: string,
  pinSalt?: string,
  kdf?: PinKdfParams | null,
): Promise<PinSessionKey> {
  const encoder = new TextEncoder()
  const password = encoder.encode(`${chutesUserId}:${pin}`)
  let salt: Uint8Array
  if (pinSalt) {
    salt = base64ToBytes(pinSalt)
  } else {
    if (kdf) throw new Error('An Argon2id PIN key needs its salt')
    const saltHash = await crypto.subtle.digest('SHA-256', encoder.encode(chutesUserId.toLowerCase()))
    salt = new Uint8Array(saltHash).slice(0, 16)
  }
  const params = kdf ? validatePinKdf(kdf) : null
  const bytes = params ? await argon2Key(password, salt, params) : await pbkdf2Key(password, salt)
  password.fill(0)
  try {
    return {
      key: bufferToBase64(bytes),
      salt: bufferToBase64(salt),
      keyType: 'pin',
      chutesUserId,
      kdf: params,
    }
  } finally {
    bytes.fill(0)
  }
}

/**
 * Create the verification material for a new PIN: a random salt, the KDF
 * parameters (Argon2id, DEFAULT_PIN_KDF), and PIN_TEST_VALUE encrypted
 * under the derived key. Send `pinSalt`, `pinKdf`, `testCiphertext` and
 * `testIv` to POST /auth/encryption-pin/set.
 */
export async function createPinTestCiphertext(
  chutesUserId: string,
  pin: string,
  kdf: PinKdfParams = DEFAULT_PIN_KDF,
): Promise<{ testCiphertext: string; testIv: string; pinSalt: string; pinKdf: PinKdfParams; sessionKey: PinSessionKey }> {
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const pinSalt = bufferToBase64(salt.buffer as ArrayBuffer)

  const sessionKey = await derivePinSessionKey(chutesUserId, pin, pinSalt, kdf)

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    base64ToBytes(sessionKey.key) as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )

  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    cryptoKey,
    new TextEncoder().encode(PIN_TEST_VALUE),
  )

  return {
    testCiphertext: bufferToBase64(encrypted),
    testIv: bufferToBase64(iv.buffer as ArrayBuffer),
    pinSalt,
    pinKdf: sessionKey.kdf ?? kdf,
    sessionKey,
  }
}

/**
 * Check a PIN by decrypting the stored test ciphertext, deriving with the
 * account's `pin_kdf` (null/absent: legacy PBKDF2). Returns the session key
 * on success, null for a wrong PIN. Unusable KDF parameters throw.
 */
export async function verifyPinZeroKnowledge(
  chutesUserId: string,
  pin: string,
  pinSalt: string,
  testCiphertext: string,
  testIv: string,
  kdf?: PinKdfParams | null,
): Promise<PinSessionKey | null> {
  const sessionKey = await derivePinSessionKey(chutesUserId, pin, pinSalt, kdf ?? null)
  try {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      base64ToBytes(sessionKey.key) as BufferSource,
      { name: 'AES-GCM' },
      false,
      ['decrypt'],
    )
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(testIv) as BufferSource },
      cryptoKey,
      base64ToBytes(testCiphertext) as BufferSource,
    )
    return new TextDecoder().decode(decrypted) === PIN_TEST_VALUE ? sessionKey : null
  } catch {
    // AES-GCM authentication failed: wrong PIN.
    return null
  }
}

// After a PIN reset the server has revoked every session, so the UI signs
// out locally; this one-shot flag lets /signin explain why.
const PIN_RESET_NOTICE_KEY = 'chutes_chat_pin_reset_notice'

export function markPinResetNotice() {
  if (typeof window === 'undefined') return
  try { sessionStorage.setItem(PIN_RESET_NOTICE_KEY, '1') } catch { /* storage unavailable */ }
}

/** True once after markPinResetNotice(); clears the flag. */
export function takePinResetNotice(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const marked = sessionStorage.getItem(PIN_RESET_NOTICE_KEY) === '1'
    sessionStorage.removeItem(PIN_RESET_NOTICE_KEY)
    return marked
  } catch {
    return false
  }
}
