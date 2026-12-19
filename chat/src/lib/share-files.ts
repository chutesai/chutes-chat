/**
 * Files of a shared chat, for the viewer: each blob is the owner's
 * ciphertext, downloaded through the public share route (no credentials)
 * and decrypted with the file key the snapshot carries, wrapped under the
 * share key. Plaintext lives only in memory: Blob objects and their URLs,
 * all revoked by `dispose()`.
 */

import * as api from './api'
import { decryptFileBytes } from './file-crypto'
import { safeBlobType, type DecryptedFileUrl } from './file-decryption'
import { unwrapSharedFileKey } from './share-crypto'
import type { ShareFileEntry, ShareFileMetadata } from './share-snapshot'

export class SharedFileStore {
  private readonly entries = new Map<string, ShareFileEntry>()
  private readonly urls = new Map<string, Promise<DecryptedFileUrl>>()
  private readonly ready = new Map<string, DecryptedFileUrl>()
  private readonly blobUrls = new Set<string>()
  private disposed = false

  constructor(
    private readonly shareId: string,
    private readonly shareKey: CryptoKey,
    files: ShareFileEntry[],
  ) {
    for (const entry of files) this.entries.set(entry.file_id, entry)
  }

  has(fileId: string): boolean {
    return this.entries.has(fileId)
  }

  metadata(fileId: string): ShareFileMetadata | undefined {
    return this.entries.get(fileId)?.metadata
  }

  /** The thumbnail entry the snapshot carries for a file, if any. */
  thumbnailOf(fileId: string): ShareFileEntry | undefined {
    for (const entry of this.entries.values()) if (entry.thumbnail_of === fileId) return entry
    return undefined
  }

  /** Download and decrypt one file. FileNotFoundError when the share doesn't carry it (or it was deleted). */
  async bytes(fileId: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; metadata: ShareFileMetadata }> {
    const entry = this.entries.get(fileId)
    if (!entry) throw new api.FileNotFoundError(fileId)
    const [key, ciphertext] = await Promise.all([
      unwrapSharedFileKey(entry, fileId, this.shareKey),
      api.downloadPublicShareFile(this.shareId, fileId, signal),
    ])
    return { bytes: await decryptFileBytes(ciphertext, key), metadata: entry.metadata }
  }

  peek(fileId: string): DecryptedFileUrl | undefined {
    return this.ready.get(fileId)
  }

  /** A blob URL of the decrypted file (one decrypt per file, shared by every caller). */
  get(fileId: string): Promise<DecryptedFileUrl> {
    const existing = this.urls.get(fileId)
    if (existing) return existing
    const promise = (async () => {
      const { bytes, metadata } = await this.bytes(fileId)
      if (this.disposed) throw new Error('The shared chat was closed.')
      // The sharer chose this metadata: an inert blob type only.
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: safeBlobType(metadata.mime) }))
      this.blobUrls.add(url)
      const result = { url, metadata }
      this.ready.set(fileId, result)
      return result
    })()
    this.urls.set(fileId, promise)
    // A failure may be retried.
    promise.catch(() => {
      if (this.urls.get(fileId) === promise) this.urls.delete(fileId)
    })
    return promise
  }

  /** Revoke every blob URL (the page is going away). */
  dispose(): void {
    this.disposed = true
    for (const url of this.blobUrls) URL.revokeObjectURL(url)
    this.blobUrls.clear()
    this.urls.clear()
    this.ready.clear()
  }
}
