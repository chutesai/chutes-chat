/**
 * File encryption, all in the browser:
 *
 * - every file gets a random 256-bit AES-GCM key;
 * - the stored blob is `IV(12) || AES-GCM(fileKey, bytes)`;
 * - the file key is AES-GCM-wrapped with the user's DEK
 *   (`wrapped_key`, `wrapped_key_iv`), bound to the file id
 *   (`chutes-chat/v3/file_key/<user>/<file_id>`);
 * - the metadata `{name, mime, size, kind, width, height, sha256?}` is
 *   encrypted with the DEK (`metadata_encrypted`, `metadata_iv`), bound to
 *   the file id (`…/file_meta/…`). The file id comes from POST /files, so
 *   both are made after it and sent with POST /files/{id}/complete
 *   (enc_version 3). A key or metadata moved onto another file won't open.
 *
 * The server sees ciphertext sizes and ids only.
 */

import { Aad, ENC_VERSION, EncryptionService } from './encryption'
import type { AttachmentKind } from './message-payload'
import { base64ToBytes, bytesToBase64 } from './utils/base64'

const IV_BYTES = 12

/** The plaintext metadata of a stored file (encrypted with the DEK). */
export interface FileMetadata {
  name: string
  mime: string
  size: number
  kind: AttachmentKind
  width?: number
  height?: number
  sha256?: string
  /** Extra: the file id of this file's encrypted thumbnail. */
  thumbnail_id?: string
  /** Extra, generated images: the prompt and model that made it. */
  prompt?: string
  model?: string
}

export interface WrappedFileKey {
  wrapped_key: string
  wrapped_key_iv: string
}

export interface EncryptedFileMetadata {
  metadata_encrypted: string
  metadata_iv: string
}

/** A fresh per-file key (extractable only so it can be wrapped once). */
export function generateFileKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
}

/** `IV(12) || AES-GCM(key, bytes)`. */
export async function encryptFileBytes(bytes: Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, bytes as BufferSource))
  const out = new Uint8Array(IV_BYTES + ct.byteLength)
  out.set(iv, 0)
  out.set(ct, IV_BYTES)
  return out
}

/** The same blob in its two parts, without the copy that joins them: a large video needs the memory. */
export async function encryptFileParts(bytes: Uint8Array, key: CryptoKey): Promise<[iv: Uint8Array, ciphertext: Uint8Array]> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  return [iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, bytes as BufferSource))]
}

/** Inverse of `encryptFileBytes`. Throws (OperationError) on a wrong key or tampered blob. */
export async function decryptFileBytes(blob: ArrayBuffer | Uint8Array, key: CryptoKey): Promise<Uint8Array> {
  const data = blob instanceof Uint8Array ? blob : new Uint8Array(blob)
  if (data.byteLength <= IV_BYTES) throw new Error('Encrypted file is too short')
  const iv = data.subarray(0, IV_BYTES)
  const ct = data.subarray(IV_BYTES)
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, ct as BufferSource))
}

/** The file key's raw bytes, unwrapped with the DEK (callers zero them after use). */
export async function unwrapFileKeyBytes(wrapped: WrappedFileKey, fileId: string, userId: string): Promise<Uint8Array> {
  return EncryptionService.decryptBytes(
    { iv: base64ToBytes(wrapped.wrapped_key_iv), ciphertext: base64ToBytes(wrapped.wrapped_key) },
    userId,
    Aad.fileKey(fileId),
  )
}

/** Wrap a file key with the user's DEK, bound to its file id. */
export async function wrapFileKey(fileKey: CryptoKey, fileId: string, userId: string): Promise<WrappedFileKey> {
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', fileKey))
  try {
    const { iv, ciphertext } = await EncryptionService.encryptBytes(raw, userId, Aad.fileKey(fileId))
    return { wrapped_key: bytesToBase64(ciphertext), wrapped_key_iv: bytesToBase64(iv) }
  } finally {
    raw.fill(0)
  }
}

/** Unwrap a file key with the DEK into a non-extractable, decrypt-only key. */
export async function unwrapFileKey(wrapped: WrappedFileKey, fileId: string, userId: string): Promise<CryptoKey> {
  const raw = await unwrapFileKeyBytes(wrapped, fileId, userId)
  try {
    return await crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM', length: 256 }, false, ['decrypt'])
  } finally {
    raw.fill(0)
  }
}

/** Encrypt file metadata with the DEK, bound to the file id (v3 text ciphertext). */
export async function encryptFileMetadata(metadata: FileMetadata, fileId: string, userId: string): Promise<EncryptedFileMetadata> {
  const encrypted = await EncryptionService.encryptMessage(JSON.stringify(metadata), userId, Aad.fileMeta(fileId))
  return { metadata_encrypted: encrypted.encryptedContent, metadata_iv: encrypted.iv }
}

/** The enc_version of a file record's key and metadata (ENC_VERSION for every new upload). */
export const FILE_ENC_VERSION = ENC_VERSION

const KINDS = new Set<AttachmentKind>(['image', 'text', 'pdf', 'video'])

/** Decrypt and validate file metadata (encrypted for `fileId`). */
export async function decryptFileMetadata(
  encrypted: EncryptedFileMetadata & { enc_version?: number | null },
  fileId: string,
  userId: string,
): Promise<FileMetadata> {
  const plaintext = await EncryptionService.decryptMessage(
    { encryptedContent: encrypted.metadata_encrypted, iv: encrypted.metadata_iv, enc_version: encrypted.enc_version ?? ENC_VERSION },
    userId,
    Aad.fileMeta(fileId),
  )
  const raw = JSON.parse(plaintext) as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
  const meta: FileMetadata = {
    name: str(raw.name) ?? 'file',
    mime: str(raw.mime) ?? 'application/octet-stream',
    size: num(raw.size) ?? 0,
    kind: KINDS.has(raw.kind as AttachmentKind) ? (raw.kind as AttachmentKind) : 'text',
  }
  const extras: Partial<FileMetadata> = {
    width: num(raw.width),
    height: num(raw.height),
    sha256: str(raw.sha256),
    thumbnail_id: str(raw.thumbnail_id),
    prompt: str(raw.prompt),
    model: str(raw.model),
  }
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) (meta as unknown as Record<string, unknown>)[key] = value
  }
  return meta
}

/** Hex SHA-256 of the plaintext bytes (stored in the encrypted metadata). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}
