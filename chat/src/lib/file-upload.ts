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
 */

import * as api from './api'
import {
  encryptFileBytes,
  encryptFileMetadata,
  FILE_ENC_VERSION,
  generateFileKey,
  sha256Hex,
  wrapFileKey,
  type FileMetadata,
} from './file-crypto'
import { primeDecryptedFile } from './file-decryption'
import type { EncryptionCredentials } from './utils/encryptionHelper'

/** Per-file cap the server enforces (25 MB of plaintext; the ciphertext adds 28 bytes). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024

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
}

export interface UploadEncryptedFileResult {
  file_id: string
  thumbnail_id?: string
  metadata: FileMetadata
}

export class FileTooLargeError extends Error {
  constructor(public readonly fileName: string, public readonly size: number) {
    super(`${fileName} is larger than the 25 MB limit.`)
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

/** Encrypt and upload a file (and its thumbnail). Resolves the completed file's ids and metadata. */
export async function uploadEncryptedFile(input: UploadEncryptedFileInput): Promise<UploadEncryptedFileResult> {
  const { bytes, creds, signal } = input
  if (bytes.byteLength > MAX_FILE_BYTES) throw new FileTooLargeError(input.metadata.name, bytes.byteLength)

  const fileKey = await generateFileKey()
  const [ciphertext, sha256] = await Promise.all([encryptFileBytes(bytes, fileKey), sha256Hex(bytes)])
  const created = await api.createFile({ size: ciphertext.byteLength, purpose: input.purpose })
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
