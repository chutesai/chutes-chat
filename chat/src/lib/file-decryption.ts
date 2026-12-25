/**
 * Decrypting stored files into blob URLs (each file has its own AES-GCM key,
 * wrapped with the DEK).
 *
 * The cache:
 * - an LRU of blob URLs bounded by entry count AND a byte budget;
 * - evicted URLs go to a graveyard and are revoked after a grace period
 *   (an evicted URL may still be on screen), or when the tab is hidden;
 * - a generation counter: `cleanup()` (auth cleared) bumps it, and a decrypt
 *   that started before can never repopulate the cache or hand plaintext to
 *   its caller afterwards;
 * - concurrent requests for one file share one decrypt.
 *
 * Plaintext only ever lives in memory (Blob objects and their URLs).
 */

import * as api from './api'
import { auth } from './auth'
import { decryptFileBytes, decryptFileMetadata, unwrapFileKey, type FileMetadata } from './file-crypto'
import { getIncognitoFile, isIncognitoFileId } from './incognito'
import type { EncryptionCredentials } from './utils/encryptionHelper'
import { safeDownloadName } from './download-name'
import type { AttachmentKind } from './message-payload'

interface CacheEntry {
  blobUrl: string
  size: number
  metadata: FileMetadata
}

export interface DecryptedFileUrl {
  url: string
  metadata: FileMetadata
}

export class DecryptionAbortedError extends Error {
  constructor() {
    super('Decryption aborted: the session changed while decrypting')
    this.name = 'DecryptionAbortedError'
  }
}

/**
 * The type a blob URL of decrypted bytes gets. Blob URLs share this page's
 * origin, so a type a browser would run as a document (HTML, SVG, XML…)
 * could execute script if someone opened the URL directly; the metadata
 * comes from ciphertext anyone may have crafted (a shared chat, a copy of
 * one). Only inert types are kept; anything else is octet-stream.
 */
const INERT_BLOB_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif',
  'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json',
  // A player goes by the type: Safari plays no video without it.
  'video/mp4', 'video/webm',
])

export function safeBlobType(mime: string | null | undefined): string {
  const type = (mime ?? '').split(';')[0].trim().toLowerCase()
  return INERT_BLOB_TYPES.has(type) ? type : 'application/octet-stream'
}

let MAX_CACHE_ENTRIES = 80
let MAX_CACHE_BYTES = 150 * 1024 * 1024
const GRAVEYARD_GRACE_MS = 60_000

const cache = new Map<string, CacheEntry>()
const metadataCache = new Map<string, FileMetadata>()
const liveBlobUrls = new Set<string>()
const graveyard = new Map<string, ReturnType<typeof setTimeout>>()
const inflight = new Map<string, Promise<DecryptedFileUrl>>()
// File records seen in a list (the library's page carries each file's
// thumbnail record): used instead of another GET until their download URL
// would expire.
const records = new Map<string, { record: api.FileRecord; until: number }>()
let totalBytes = 0
let generation = 0

function getCached(fileId: string): CacheEntry | undefined {
  const entry = cache.get(fileId)
  if (!entry) return undefined
  cache.delete(fileId)
  cache.set(fileId, entry)
  return entry
}

function bury(blobUrl: string) {
  if (graveyard.has(blobUrl)) return
  const timer = setTimeout(() => {
    graveyard.delete(blobUrl)
    URL.revokeObjectURL(blobUrl)
  }, GRAVEYARD_GRACE_MS)
  graveyard.set(blobUrl, timer)
}

function deleteEntry(fileId: string) {
  const entry = cache.get(fileId)
  cache.delete(fileId)
  if (!entry) return
  totalBytes -= entry.size
  liveBlobUrls.delete(entry.blobUrl)
  bury(entry.blobUrl)
}

function store(fileId: string, entry: CacheEntry) {
  if (cache.has(fileId)) deleteEntry(fileId)
  cache.set(fileId, entry)
  liveBlobUrls.add(entry.blobUrl)
  totalBytes += entry.size
  // Keep the just-inserted entry even when it alone exceeds the budget.
  while (cache.size > MAX_CACHE_ENTRIES || (totalBytes > MAX_CACHE_BYTES && cache.size > 1)) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    deleteEntry(oldest.value)
  }
}

/** An incognito chat's file, from memory (it was never uploaded). */
function incognitoFile(fileId: string): { bytes: Uint8Array; metadata: FileMetadata } {
  const kept = getIncognitoFile(fileId)
  if (!kept) throw new api.FileNotFoundError(fileId)
  return kept
}

/**
 * Fetch the record, unwrap the key, download and decrypt. Not cached (callers cache). An incognito chat's file comes
 * from memory.
 */
export async function decryptStoredFile(
  fileId: string,
  creds: EncryptionCredentials,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; metadata: FileMetadata }> {
  if (isIncognitoFileId(fileId)) return incognitoFile(fileId)
  const generationAtStart = generation
  const known = records.get(fileId)
  const record = known && known.until > Date.now() ? known.record : await api.getFile(fileId)
  if (!record.wrapped_key || !record.wrapped_key_iv || !record.metadata_encrypted || !record.metadata_iv) {
    throw new Error('This file was never finished uploading.')
  }
  const metadata = metadataCache.get(fileId) ?? await decryptFileMetadata(
    { metadata_encrypted: record.metadata_encrypted, metadata_iv: record.metadata_iv, enc_version: record.enc_version },
    fileId,
    creds.userId,
  )
  const key = await unwrapFileKey({ wrapped_key: record.wrapped_key, wrapped_key_iv: record.wrapped_key_iv }, fileId, creds.userId)
  let ciphertext: Uint8Array
  try {
    ciphertext = await api.downloadFileBytes(record, signal)
  } catch (err) {
    // Presigned download URLs live 60 s: a record kept from a list may
    // have outlived its URL. Ask for a fresh one once.
    if (record === known?.record && !(err instanceof api.FileNotFoundError) && !signal?.aborted) {
      records.delete(fileId)
      ciphertext = await api.downloadFileBytes(await api.getFile(fileId), signal)
    } else {
      throw err
    }
  }
  const bytes = await decryptFileBytes(ciphertext, key)
  if (generationAtStart !== generation) throw new DecryptionAbortedError()
  metadataCache.set(fileId, metadata)
  return { bytes, metadata }
}

/** Remember records from a list response (and their thumbnails) for the decrypts that follow. */
export function primeFileRecords(list: api.FileRecord[]): void {
  const now = Date.now()
  const put = (record: api.FileRecord) => {
    if (!record.file_id || !record.wrapped_key || !record.download) return
    // Presigned URLs live 60 s: keep a listed record for at most half of that.
    const ttl = Math.min(30_000, record.download.expires_in ? Math.max(0, record.download.expires_in * 1000 - 30_000) : 30_000)
    records.set(record.file_id, { record, until: now + ttl })
  }
  for (const record of list) {
    put(record)
    if (record.thumbnail) put(record.thumbnail)
  }
  if (records.size > 2000) {
    for (const [id, entry] of records) if (entry.until <= now) records.delete(id)
  }
}

/** Decrypt just a file's metadata (library cards). Cached per file. */
export async function getFileMetadata(
  fileId: string,
  creds: EncryptionCredentials,
  record?: Pick<api.FileRecord, 'metadata_encrypted' | 'metadata_iv' | 'enc_version'>,
): Promise<FileMetadata> {
  const cached = metadataCache.get(fileId)
  if (cached) return cached
  if (isIncognitoFileId(fileId)) return incognitoFile(fileId).metadata
  const generationAtStart = generation
  const source = record?.metadata_encrypted && record.metadata_iv ? record : await api.getFile(fileId)
  if (!source.metadata_encrypted || !source.metadata_iv) throw new Error('This file has no metadata.')
  const metadata = await decryptFileMetadata(
    { metadata_encrypted: source.metadata_encrypted, metadata_iv: source.metadata_iv, enc_version: source.enc_version },
    fileId,
    creds.userId,
  )
  if (generationAtStart !== generation) throw new DecryptionAbortedError()
  metadataCache.set(fileId, metadata)
  return metadata
}

/** A blob URL of the decrypted file (LRU-cached), plus its metadata. */
export function getDecryptedFileUrl(fileId: string, creds: EncryptionCredentials): Promise<DecryptedFileUrl> {
  const cached = getCached(fileId)
  if (cached) return Promise.resolve({ url: cached.blobUrl, metadata: cached.metadata })
  const existing = inflight.get(fileId)
  if (existing) return existing
  const generationAtStart = generation
  const promise = (async () => {
    const { bytes, metadata } = await decryptStoredFile(fileId, creds)
    if (generationAtStart !== generation) throw new DecryptionAbortedError()
    const again = getCached(fileId)
    if (again) return { url: again.blobUrl, metadata: again.metadata }
    const blob = new Blob([bytes as BlobPart], { type: safeBlobType(metadata.mime) })
    const url = URL.createObjectURL(blob)
    store(fileId, { blobUrl: url, size: blob.size, metadata })
    return { url, metadata }
  })()
  inflight.set(fileId, promise)
  void promise.finally(() => {
    if (inflight.get(fileId) === promise) inflight.delete(fileId)
  }).catch(() => {})
  return promise
}

/**
 * Seed the cache with plaintext the browser already has (a file it just
 * encrypted and uploaded), so it renders without a download.
 */
export function primeDecryptedFile(fileId: string, bytes: Uint8Array, metadata: FileMetadata): string {
  const blob = new Blob([bytes as BlobPart], { type: safeBlobType(metadata.mime) })
  const url = URL.createObjectURL(blob)
  metadataCache.set(fileId, metadata)
  store(fileId, { blobUrl: url, size: blob.size, metadata })
  return url
}

/** The cached URL for a file, if any (no decrypt). */
export function peekDecryptedFileUrl(fileId: string): string | undefined {
  return cache.get(fileId)?.blobUrl
}

export function peekFileMetadata(fileId: string): FileMetadata | undefined {
  return metadataCache.get(fileId)
}

/** Whether a URL handed out earlier is still cached (not evicted). */
export function isLiveBlobUrl(url: string): boolean {
  return liveBlobUrls.has(url)
}

/**
 * Let go of a file's blob URL once a view no longer needs it (a thumbnail the
 * full image replaced): it leaves the cache and is revoked after the grace
 * period like an evicted one, because another view of the same file may
 * still show it. Only when `blobUrl` is still the cached one; metadata and
 * the file record stay.
 */
export function releaseDecryptedFile(fileId: string, blobUrl: string): void {
  if (cache.get(fileId)?.blobUrl !== blobUrl) return
  deleteEntry(fileId)
}

/** Drop a file from the caches (deleted, or its decrypt is suspect). */
export function forgetFile(fileId: string): void {
  deleteEntry(fileId)
  metadataCache.delete(fileId)
  records.delete(fileId)
}

export function flushGraveyard(): void {
  graveyard.forEach((timer, url) => {
    clearTimeout(timer)
    URL.revokeObjectURL(url)
  })
  graveyard.clear()
}

/** Revoke everything now (auth cleared): no grace period at the security boundary. */
export function cleanupDecryptedFiles(): void {
  generation += 1
  cache.forEach((entry) => URL.revokeObjectURL(entry.blobUrl))
  cache.clear()
  metadataCache.clear()
  liveBlobUrls.clear()
  inflight.clear()
  records.clear()
  totalBytes = 0
  flushGraveyard()
}

/** Test hook: shrink the bounds. */
export function _setDecryptionCacheLimits(entries: number, bytes: number): void {
  MAX_CACHE_ENTRIES = entries
  MAX_CACHE_BYTES = bytes
}

/** Test hook: cache size and byte total. */
export function _decryptionCacheStats(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: totalBytes }
}

/**
 * Save decrypted bytes as a download (an object URL on a temporary link).
 * The name is someone's metadata: it's cleaned and given the extension of
 * the file's kind/MIME type (lib/download-name.ts) before it's used.
 */
export function downloadBlob(
  bytesOrUrl: Uint8Array | string,
  filename: string,
  mime = 'application/octet-stream',
  kind?: AttachmentKind,
): void {
  const ownUrl = typeof bytesOrUrl !== 'string'
  const url = ownUrl ? URL.createObjectURL(new Blob([bytesOrUrl as BlobPart], { type: safeBlobType(mime) })) : bytesOrUrl
  const link = document.createElement('a')
  link.href = url
  link.download = safeDownloadName(filename, { kind, mime })
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  link.remove()
  if (ownUrl) setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

// Decrypted files are per-user secrets: wipe them whenever auth is cleared.
if (typeof window !== 'undefined') {
  auth.onAuthCleared(() => cleanupDecryptedFiles())
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushGraveyard()
  })
}
