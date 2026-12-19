/**
 * Share-link cryptography, all in the browser.
 *
 * - The share key is 32 random bytes, an AES-256-GCM key, written into the
 *   link's URL fragment as base64url (`#k=…`). Browsers never send the
 *   fragment, so the server never sees it.
 * - The snapshot is AES-GCM under the share key with a fixed AAD (format
 *   `enc_version` 1).
 * - Shared files keep their blobs: each file key is unwrapped with the
 *   owner's DEK and wrapped again under the share key, with the file id in
 *   the AAD so a wrapped key can't be moved onto another file.
 * - A key read from a link (or from the owner's stored copy) must be exactly
 *   43 base64url characters, the canonical encoding of 32 bytes.
 */

import { unwrapFileKeyBytes, type WrappedFileKey } from './file-crypto'
import { base64ToBytes, bytesToBase64 } from './utils/base64'

export const SHARE_ENC_VERSION = 1 as const
export const SHARE_KEY_BYTES = 32
/** base64url, no padding, of SHARE_KEY_BYTES. */
export const SHARE_KEY_CHARS = 43
const IV_BYTES = 12
const SNAPSHOT_AAD = 'chutes-chat/share-snapshot/v1'
const FILE_KEY_AAD_PREFIX = 'chutes-chat/share-file-key/v1:'

const encoder = new TextEncoder()

/** The snapshot didn't decrypt: the key is wrong (a mistyped or damaged link) or the data was altered. */
export class ShareKeyError extends Error {
  constructor(message = 'This link’s key doesn’t open the shared chat.') {
    super(message)
    this.name = 'ShareKeyError'
  }
}

/** The link has no usable key (`#k=…` missing or malformed). */
export class MissingShareKeyError extends Error {
  constructor() {
    super('This link is missing its key.')
    this.name = 'MissingShareKeyError'
  }
}

export interface ShareKey {
  /** AES-GCM key for encrypt/decrypt (non-extractable). */
  key: CryptoKey
  /** The raw bytes as base64url: what the link carries. */
  encoded: string
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlToBytes(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('not base64url')
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  return base64ToBytes(padded)
}

function importRawKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** A fresh random share key. */
export async function generateShareKey(): Promise<ShareKey> {
  const raw = crypto.getRandomValues(new Uint8Array(SHARE_KEY_BYTES))
  try {
    return { key: await importRawKey(raw), encoded: bytesToBase64Url(raw) }
  } finally {
    raw.fill(0)
  }
}

/**
 * Whether `encoded` is a share key as links carry it: exactly 43 base64url
 * characters that canonically encode 32 bytes (the unused low bits of the
 * last character are zero, so one key has exactly one link form).
 */
export function isWellFormedShareKey(encoded: unknown): encoded is string {
  if (typeof encoded !== 'string' || encoded.length !== SHARE_KEY_CHARS || !/^[A-Za-z0-9_-]+$/.test(encoded)) return false
  try {
    const raw = base64UrlToBytes(encoded)
    const ok = raw.byteLength === SHARE_KEY_BYTES && bytesToBase64Url(raw) === encoded
    raw.fill(0)
    return ok
  } catch {
    return false
  }
}

/** The share key from its link form; throws MissingShareKeyError unless it is 43 canonical base64url characters. */
export async function importShareKey(encoded: string): Promise<ShareKey> {
  if (!isWellFormedShareKey(encoded)) throw new MissingShareKeyError()
  let raw: Uint8Array
  try {
    raw = base64UrlToBytes(encoded)
  } catch {
    throw new MissingShareKeyError()
  }
  if (raw.byteLength !== SHARE_KEY_BYTES) throw new MissingShareKeyError()
  try {
    return { key: await importRawKey(raw), encoded }
  } finally {
    raw.fill(0)
  }
}

/** The `k` parameter of a URL fragment (`#k=…`, other `&` parameters ignored), or null. */
export function readShareKeyFromHash(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  for (const part of fragment.split('&')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq) === 'k') {
      const value = part.slice(eq + 1).trim()
      return value || null
    }
  }
  return null
}

/** A fresh share id for POST /shares: 16 CSPRNG bytes, 22 base64url characters. */
export function generateShareId(): string {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))
}

/** The link a share opens at. */
export function buildShareUrl(origin: string, shareId: string, encodedKey: string): string {
  return `${origin.replace(/\/+$/, '')}/s/${encodeURIComponent(shareId)}#k=${encodedKey}`
}

export interface EncryptedSnapshot {
  snapshot_encrypted: string
  snapshot_iv: string
  enc_version: typeof SHARE_ENC_VERSION
}

/** Encrypt a snapshot object (JSON) under the share key. */
export async function encryptSnapshot(snapshot: unknown, shareKey: CryptoKey): Promise<EncryptedSnapshot> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: encoder.encode(SNAPSHOT_AAD) as BufferSource },
    shareKey,
    encoder.encode(JSON.stringify(snapshot)) as BufferSource,
  ))
  return { snapshot_encrypted: bytesToBase64(ct), snapshot_iv: bytesToBase64(iv), enc_version: SHARE_ENC_VERSION }
}

/**
 * Decrypt and parse a snapshot: the raw ciphertext (`snapshot_ciphertext`,
 * what GET /public/shares/{id}/snapshot serves) or its base64 form
 * (`snapshot_encrypted`, as POST /shares takes it). Throws ShareKeyError
 * when the key doesn't open it.
 */
export async function decryptSnapshot(
  encrypted: { snapshot_ciphertext?: Uint8Array; snapshot_encrypted?: string; snapshot_iv: string; enc_version?: number },
  shareKey: CryptoKey,
): Promise<unknown> {
  if (encrypted.enc_version !== undefined && encrypted.enc_version !== SHARE_ENC_VERSION) {
    throw new ShareKeyError('This shared chat uses a format this app doesn’t understand.')
  }
  let plaintext: ArrayBuffer
  try {
    const ciphertext = encrypted.snapshot_ciphertext ?? base64ToBytes(encrypted.snapshot_encrypted ?? '')
    plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64ToBytes(encrypted.snapshot_iv) as BufferSource,
        additionalData: encoder.encode(SNAPSHOT_AAD) as BufferSource,
      },
      shareKey,
      ciphertext as BufferSource,
    )
  } catch {
    throw new ShareKeyError()
  }
  try {
    return JSON.parse(new TextDecoder().decode(plaintext))
  } catch {
    throw new ShareKeyError('The shared chat is damaged.')
  }
}

export interface ShareWrappedFileKey {
  share_wrapped_key: string
  share_wrapped_key_iv: string
}

/**
 * Re-wrap a stored file's key for a share: unwrap it with the owner's DEK
 * and wrap the raw bytes under the share key (AAD names the file). The raw
 * key bytes are zeroed afterwards. The blob itself is untouched.
 */
export async function rewrapFileKeyForShare(
  wrapped: WrappedFileKey,
  fileId: string,
  userId: string,
  shareKey: CryptoKey,
): Promise<ShareWrappedFileKey> {
  // The owner's wrapped key is bound to this file id: one moved here
  // from another file fails to unwrap.
  const raw = await unwrapFileKeyBytes(wrapped, fileId, userId)
  try {
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: encoder.encode(FILE_KEY_AAD_PREFIX + fileId) as BufferSource },
      shareKey,
      raw as BufferSource,
    ))
    return { share_wrapped_key: bytesToBase64(ct), share_wrapped_key_iv: bytesToBase64(iv) }
  } finally {
    raw.fill(0)
  }
}

/** A shared file's key (decrypt-only, non-extractable) from its share-wrapped form. */
export async function unwrapSharedFileKey(
  wrapped: ShareWrappedFileKey,
  fileId: string,
  shareKey: CryptoKey,
): Promise<CryptoKey> {
  const raw = new Uint8Array(await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: base64ToBytes(wrapped.share_wrapped_key_iv) as BufferSource,
      additionalData: encoder.encode(FILE_KEY_AAD_PREFIX + fileId) as BufferSource,
    },
    shareKey,
    base64ToBytes(wrapped.share_wrapped_key) as BufferSource,
  ))
  try {
    return await crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
  } finally {
    raw.fill(0)
  }
}
