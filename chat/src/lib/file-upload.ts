/**
 * The encrypted upload pipeline:
 *
 *   encrypt in the browser → POST /files → PUT ciphertext → POST /files/{id}/complete
 *
 * with an optional thumbnail stored as a second encrypted file
 * (`purpose: "thumbnail"`, `thumbnail_of`). The thumbnail is best effort: a
 * failure there never fails the file itself. Files created before a failure
 * are deleted (best effort; the server also removes files that are never
 * completed or linked within 24 h).
 *
 * An incognito chat's files take none of this: they are kept in this page's
 * memory (lib/incognito.ts) and never uploaded.
 */

import * as api from './api'
import {
  encryptFileBytes,
  encryptFileMetadata,
  encryptFileParts,
  FILE_ENC_VERSION,
  generateFileKey,
  sha256Hex,
  wrapFileKey,
  type FileMetadata,
} from './file-crypto'
import { primeDecryptedFile } from './file-decryption'
import { keepIncognitoFile } from './incognito'
import type { EncryptionCredentials } from './utils/encryptionHelper'

/** Per-file cap the server enforces (25 MB of plaintext; the ciphertext adds 28 bytes). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024
/** The cap of a generated video. */
export const MAX_VIDEO_BYTES = 200 * 1024 * 1024
/**
 * Encrypting a video takes about four times its size in memory. Above this a phone offers its download, and saves it
 * only when asked to: a page that runs out of memory is closed by the phone.
 */
export const PHONE_VIDEO_BYTES = 60 * 1024 * 1024

export function isPhone(): boolean {
  if (typeof navigator === 'undefined') return false
  const hints = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData
  return hints?.mobile === true || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
    // An iPad asks for desktop pages under a Mac's name.
    || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
}

export interface ThumbnailInput {
  bytes: Uint8Array
  width: number
  height: number
  mime?: string
}

export interface UploadEncryptedFileInput {
  bytes: Uint8Array
  /** Name, MIME, kind, dimensions (+ prompt/model for generated images). `size`/`sha256` are filled in. */
  metadata: Omit<FileMetadata, 'size' | 'sha256' | 'thumbnail_id'>
  purpose: 'attachment' | 'generated'
  thumbnail?: ThumbnailInput | null
  creds: EncryptionCredentials
  signal?: AbortSignal
  /** The file belongs to an incognito chat: keep it (and its thumbnail) in this page's memory, upload nothing. */
  incognito?: boolean
}

export interface UploadEncryptedFileResult {
  file_id: string
  thumbnail_id?: string
  metadata: FileMetadata
}

export class FileTooLargeError extends Error {
  constructor(public readonly fileName: string, public readonly size: number, limit = MAX_FILE_BYTES) {
    super(`${fileName} is larger than the ${limit / (1024 * 1024)} MB limit.`)
    this.name = 'FileTooLargeError'
  }
}

/** Wrap the key and encrypt the metadata for this file id (both name it), then complete. */
async function completeEncrypted(fileId: string, fileKey: CryptoKey, metadata: FileMetadata, creds: EncryptionCredentials) {
  const [wrapped, encryptedMetadata] = await Promise.all([
    wrapFileKey(fileKey, fileId, creds.userId),
    encryptFileMetadata(metadata, fileId, creds.userId),
  ])
  await api.completeFile(fileId, { ...wrapped, ...encryptedMetadata, enc_version: FILE_ENC_VERSION })
}

async function uploadThumbnail(
  parentId: string,
  thumbnail: ThumbnailInput,
  creds: EncryptionCredentials,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let thumbId: string | undefined
  try {
    const key = await generateFileKey()
    const ciphertext = await encryptFileBytes(thumbnail.bytes, key)
    const created = await api.createFile({ size: ciphertext.byteLength, purpose: 'thumbnail', thumbnail_of: parentId })
    thumbId = created.file_id
    await api.uploadFileBlob(created.upload, ciphertext, signal)
    const metadata: FileMetadata = {
      name: 'thumbnail.jpg',
      mime: thumbnail.mime ?? 'image/jpeg',
      size: thumbnail.bytes.byteLength,
      kind: 'image',
      width: thumbnail.width,
      height: thumbnail.height,
    }
    await completeEncrypted(created.file_id, key, metadata, creds)
    primeDecryptedFile(created.file_id, thumbnail.bytes, metadata)
    return created.file_id
  } catch (err) {
    if (signal?.aborted) throw err
    console.warn('Thumbnail upload failed (the file is stored without one):', err)
    if (thumbId) void api.deleteFile(thumbId).catch(() => {})
    return undefined
  }
}

/** An incognito chat's file: kept in memory (and shown from there), with its thumbnail. */
async function keepInMemory(input: UploadEncryptedFileInput): Promise<UploadEncryptedFileResult> {
  const { bytes, thumbnail } = input
  if (input.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  let thumbnailId: string | undefined
  if (thumbnail) {
    const thumbnailMetadata: FileMetadata = {
      name: 'thumbnail.jpg',
      mime: thumbnail.mime ?? 'image/jpeg',
      size: thumbnail.bytes.byteLength,
      kind: 'image',
      width: thumbnail.width,
      height: thumbnail.height,
    }
    thumbnailId = keepIncognitoFile(thumbnail.bytes, thumbnailMetadata)
    primeDecryptedFile(thumbnailId, thumbnail.bytes, thumbnailMetadata)
  }
  const metadata: FileMetadata = {
    ...input.metadata,
    size: bytes.byteLength,
    sha256: await sha256Hex(bytes),
    ...(thumbnailId ? { thumbnail_id: thumbnailId } : {}),
  }
  const fileId = keepIncognitoFile(bytes, metadata)
  primeDecryptedFile(fileId, bytes, metadata)
  return { file_id: fileId, ...(thumbnailId ? { thumbnail_id: thumbnailId } : {}), metadata }
}

/** Encrypt and upload a file (and its thumbnail). Resolves the completed file's ids and metadata. */
export async function uploadEncryptedFile(input: UploadEncryptedFileInput): Promise<UploadEncryptedFileResult> {
  const { bytes, creds, signal } = input
  const video = input.purpose === 'generated' && input.metadata.kind === 'video'
  const limit = video ? MAX_VIDEO_BYTES : MAX_FILE_BYTES
  if (bytes.byteLength > limit) throw new FileTooLargeError(input.metadata.name, bytes.byteLength, limit)
  if (input.incognito) return keepInMemory(input)

  const fileKey = await generateFileKey()
  // A video is hashed and encrypted one after the other, as each works on a copy of its own, and goes up in its two parts.
  const [ciphertext, sha256] = video
    ? await (async () => {
        const hash = await sha256Hex(bytes)
        return [new Blob(await encryptFileParts(bytes, fileKey) as BlobPart[]), hash] as const
      })()
    : await Promise.all([encryptFileBytes(bytes, fileKey), sha256Hex(bytes)])
  const created = await api.createFile({ size: ciphertext instanceof Blob ? ciphertext.size : ciphertext.byteLength, purpose: input.purpose })
  try {
    const thumbnailId = input.thumbnail ? await uploadThumbnail(created.file_id, input.thumbnail, creds, signal) : undefined
    await api.uploadFileBlob(created.upload, ciphertext, signal)
    const metadata: FileMetadata = {
      ...input.metadata,
      size: bytes.byteLength,
      sha256,
      ...(thumbnailId ? { thumbnail_id: thumbnailId } : {}),
    }
    await completeEncrypted(created.file_id, fileKey, metadata, creds)
    primeDecryptedFile(created.file_id, bytes, metadata)
    return { file_id: created.file_id, ...(thumbnailId ? { thumbnail_id: thumbnailId } : {}), metadata }
  } catch (err) {
    void api.deleteFile(created.file_id).catch(() => {})
    throw err
  }
}
