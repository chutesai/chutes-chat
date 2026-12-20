/**
 * Attachments: what can be attached, preparing a picked/pasted/dropped file
 * (read, thumbnail, text or PDF extraction, encrypt + upload), and the
 * in-memory caches of what the model is sent for each file (inlined text,
 * image data URLs).
 *
 * Kinds:
 * - image: PNG, JPEG, WebP, GIF. Sent as `image_url` data URLs (the 4 most
 *   recent in the history), only to models whose `input_modalities`
 *   include `image`.
 * - text: plain text, markdown, CSV, JSON and code. Inlined as
 *   `[Attached file: name]` + a fenced block, ≤ 100 KB per file.
 * - pdf: text extracted in the browser with pdf.js, ≤ 200 KB, inlined the
 *   same way with a note when truncated.
 *
 * Every file is ≤ 25 MB (the server's per-file limit).
 */

import { auth } from './auth'
import { decryptStoredFile } from './file-decryption'
import { MAX_FILE_BYTES, uploadEncryptedFile } from './file-upload'
import { extractPdf, imageDataUrlForModel, inspectImage, truncateUtf8 } from './media'
import type { AttachmentKind, MessageAttachment } from './message-payload'
import type { EncryptionCredentials } from './utils/encryptionHelper'

export { MAX_FILE_BYTES }
export const MAX_ATTACHMENTS_PER_MESSAGE = 10
export const TEXT_INLINE_LIMIT_BYTES = 100 * 1024
export const PDF_TEXT_LIMIT_BYTES = 200 * 1024

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const IMAGE_EXTENSIONS: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }

/** Extensions read as text (with the MIME used when the browser reports none). */
const TEXT_EXTENSIONS: Record<string, string> = {
  txt: 'text/plain', text: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', jsonl: 'application/jsonl',
  xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml', toml: 'application/toml',
  ini: 'text/plain', cfg: 'text/plain', conf: 'text/plain', env: 'text/plain', html: 'text/html', htm: 'text/html',
  css: 'text/css', scss: 'text/x-scss', less: 'text/x-less', js: 'text/javascript', mjs: 'text/javascript',
  cjs: 'text/javascript', jsx: 'text/javascript', ts: 'text/x-typescript', tsx: 'text/x-typescript',
  py: 'text/x-python', rb: 'text/x-ruby', go: 'text/x-go', rs: 'text/x-rust', java: 'text/x-java',
  kt: 'text/x-kotlin', kts: 'text/x-kotlin', scala: 'text/x-scala', swift: 'text/x-swift', c: 'text/x-c',
  h: 'text/x-c', cc: 'text/x-c++', cpp: 'text/x-c++', cxx: 'text/x-c++', hpp: 'text/x-c++', cs: 'text/x-csharp',
  php: 'text/x-php', pl: 'text/x-perl', r: 'text/x-r', lua: 'text/x-lua', dart: 'text/x-dart', sh: 'text/x-shellscript',
  bash: 'text/x-shellscript', zsh: 'text/x-shellscript', fish: 'text/x-shellscript', ps1: 'text/plain', sql: 'application/sql',
  graphql: 'text/plain', gql: 'text/plain', proto: 'text/plain', vue: 'text/plain', svelte: 'text/plain',
  ex: 'text/plain', exs: 'text/plain', erl: 'text/plain', hs: 'text/plain', clj: 'text/plain', ml: 'text/plain',
  tex: 'text/x-tex', bib: 'text/plain', rst: 'text/plain', adoc: 'text/plain', diff: 'text/x-diff', patch: 'text/x-diff',
  dockerfile: 'text/plain', makefile: 'text/plain', gradle: 'text/plain', lock: 'text/plain', srt: 'text/plain', vtt: 'text/vtt',
}
const TEXT_MIMES = new Set([
  'application/json', 'application/ld+json', 'application/jsonl', 'application/x-ndjson', 'application/xml',
  'application/yaml', 'application/x-yaml', 'application/toml', 'application/sql', 'application/javascript',
  'application/typescript', 'application/x-sh', 'application/csv',
])

function extensionOf(name: string): string {
  const lower = name.toLowerCase()
  const base = lower.split('/').pop() ?? lower
  if (base === 'dockerfile' || base === 'makefile') return base
  const match = /\.([a-z0-9]+)$/.exec(base)
  return match?.[1] ?? ''
}

/** What a file would be attached as, or null when it isn't supported. */
export function classifyFile(file: { name: string; type: string }): { kind: AttachmentKind; mime: string } | null {
  const ext = extensionOf(file.name)
  const type = (file.type || '').toLowerCase()
  if (IMAGE_MIMES.has(type)) return { kind: 'image', mime: type }
  if (!type && IMAGE_EXTENSIONS[ext]) return { kind: 'image', mime: IMAGE_EXTENSIONS[ext] }
  if (type === 'application/pdf' || ext === 'pdf') return { kind: 'pdf', mime: 'application/pdf' }
  if (type.startsWith('image/')) return null // HEIC, SVG, TIFF, …: not supported
  if (type.startsWith('text/') || TEXT_MIMES.has(type)) return { kind: 'text', mime: type }
  if (TEXT_EXTENSIONS[ext]) return { kind: 'text', mime: type && type !== 'application/octet-stream' ? type : TEXT_EXTENSIONS[ext] }
  return null
}

export const ACCEPTED_FILE_TYPES = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'text/*',
  ...Object.keys(TEXT_EXTENSIONS).filter((e) => e !== 'dockerfile' && e !== 'makefile').map((e) => `.${e}`),
  '.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif',
].join(',')

export const ACCEPTED_IMAGE_TYPES = 'image/png,image/jpeg,image/webp,image/gif'

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

/** Why a file can't be attached (null when it can). */
export function attachmentRejection(file: { name: string; type: string; size: number }): string | null {
  if (!classifyFile(file)) return `${file.name}: this file type isn't supported. Attach images (PNG, JPEG, WebP, GIF), PDFs, or text, markdown, CSV, JSON and code files.`
  if (file.size > MAX_FILE_BYTES) return `${file.name} is larger than the 25 MB limit.`
  if (file.size === 0) return `${file.name} is empty.`
  return null
}

// ---------------------------------------------------------------------------
// What the model is sent per file (memory only; cleared on sign-out)
// ---------------------------------------------------------------------------

interface TextContent { text: string; truncated: boolean }

const textCache = new Map<string, TextContent>()
const imageCache = new Map<string, string>() // file_id → data URL (LRU by insertion order)
let imageCacheBytes = 0
const IMAGE_CACHE_BUDGET = 64 * 1024 * 1024
const pendingText = new Map<string, Promise<TextContent | null>>()
const pendingImages = new Map<string, Promise<string | null>>()
let contentGeneration = 0

function rememberImage(fileId: string, dataUrl: string) {
  const prior = imageCache.get(fileId)
  if (prior) {
    imageCache.delete(fileId)
    imageCacheBytes -= prior.length
  }
  imageCache.set(fileId, dataUrl)
  imageCacheBytes += dataUrl.length
  while (imageCacheBytes > IMAGE_CACHE_BUDGET && imageCache.size > 1) {
    const oldest = imageCache.keys().next().value as string
    imageCacheBytes -= imageCache.get(oldest)!.length
    imageCache.delete(oldest)
  }
}

/** Record what a just-prepared attachment sends, so the next turns don't re-decrypt it. */
export function rememberAttachmentContent(fileId: string, content: { text?: string; truncated?: boolean; dataUrl?: string }): void {
  if (content.text !== undefined) textCache.set(fileId, { text: content.text, truncated: Boolean(content.truncated) })
  if (content.dataUrl) rememberImage(fileId, content.dataUrl)
}

/** Forget what these files send (an incognito chat's, when it ends). */
export function forgetAttachmentContent(fileIds: Iterable<string>): void {
  for (const fileId of fileIds) {
    textCache.delete(fileId)
    const image = imageCache.get(fileId)
    if (image !== undefined) {
      imageCache.delete(fileId)
      imageCacheBytes -= image.length
    }
  }
}

export function clearAttachmentContent(): void {
  contentGeneration += 1
  textCache.clear()
  imageCache.clear()
  pendingText.clear()
  pendingImages.clear()
  imageCacheBytes = 0
}

/**
 * The inlined text of a text/PDF attachment: from the cache, else the file
 * is decrypted (and a PDF re-extracted). Null when the file is gone or
 * unreadable.
 */
export function resolveAttachmentText(attachment: MessageAttachment, creds: EncryptionCredentials): Promise<TextContent | null> {
  const cached = textCache.get(attachment.file_id)
  if (cached) return Promise.resolve(cached)
  const existing = pendingText.get(attachment.file_id)
  if (existing) return existing
  const generation = contentGeneration
  const promise = (async () => {
    try {
      const { bytes } = await decryptStoredFile(attachment.file_id, creds)
      const content = attachment.kind === 'pdf'
        ? await extractPdf(bytes, { maxTextBytes: PDF_TEXT_LIMIT_BYTES, thumbnail: false })
        : truncateUtf8(new TextDecoder().decode(bytes), TEXT_INLINE_LIMIT_BYTES)
      const value = { text: content.text, truncated: content.truncated }
      if (generation === contentGeneration) textCache.set(attachment.file_id, value)
      return value
    } catch (err) {
      console.warn('Attachment text unavailable:', attachment.file_id, err)
      return null
    } finally {
      pendingText.delete(attachment.file_id)
    }
  })()
  pendingText.set(attachment.file_id, promise)
  return promise
}

/** A data URL of an image attachment for the model (cache, else decrypt). Null when gone. */
export function resolveImageDataUrl(fileId: string, mime: string, creds: EncryptionCredentials): Promise<string | null> {
  const cached = imageCache.get(fileId)
  if (cached) {
    rememberImage(fileId, cached)
    return Promise.resolve(cached)
  }
  const existing = pendingImages.get(fileId)
  if (existing) return existing
  const generation = contentGeneration
  const promise = (async () => {
    try {
      const { bytes, metadata } = await decryptStoredFile(fileId, creds)
      const dataUrl = await imageDataUrlForModel(bytes, metadata.mime || mime)
      if (generation === contentGeneration) rememberImage(fileId, dataUrl)
      return dataUrl
    } catch (err) {
      console.warn('Image attachment unavailable:', fileId, err)
      return null
    } finally {
      pendingImages.delete(fileId)
    }
  })()
  pendingImages.set(fileId, promise)
  return promise
}

if (typeof window !== 'undefined') auth.onAuthCleared(() => clearAttachmentContent())

// ---------------------------------------------------------------------------
// Preparing a file the user picked
// ---------------------------------------------------------------------------

/** A Blob's bytes (FileReader where `Blob.arrayBuffer` is missing). */
export function readFileBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then((buffer) => new Uint8Array(buffer))
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read the file'))
    reader.readAsArrayBuffer(blob)
  })
}

/** A file ready to go on a message: its payload reference plus what the model is sent. */
export interface ReadyAttachment {
  attachment: MessageAttachment
  text?: string
  truncated?: boolean
  dataUrl?: string
}

/**
 * Read a file, build what the model is sent (inlined text, PDF text, an
 * image data URL), make a thumbnail (images, PDFs), then encrypt and upload
 * it and its thumbnail (`incognito`: keep both in this page's memory
 * instead). Throws a user-facing Error on failure.
 */
export async function prepareAndUploadAttachment(
  file: File,
  creds: EncryptionCredentials,
  signal?: AbortSignal,
  options: { incognito?: boolean } = {},
): Promise<ReadyAttachment> {
  const rejection = attachmentRejection(file)
  if (rejection) throw new Error(rejection)
  const { kind, mime } = classifyFile(file)!
  const bytes = await readFileBytes(file)

  let width: number | undefined
  let height: number | undefined
  let thumbnail: { bytes: Uint8Array; width: number; height: number } | null = null
  let text: string | undefined
  let truncated: boolean | undefined
  let dataUrl: string | undefined

  if (kind === 'image') {
    const info = await inspectImage(new Blob([bytes as BlobPart], { type: mime }))
    if (info) {
      width = info.width
      height = info.height
      thumbnail = info.thumbnail
    }
    dataUrl = await imageDataUrlForModel(bytes, mime)
  } else if (kind === 'pdf') {
    try {
      const pdf = await extractPdf(bytes, { maxTextBytes: PDF_TEXT_LIMIT_BYTES })
      text = pdf.text
      truncated = pdf.truncated
      thumbnail = pdf.thumbnail
      if (!text.trim()) text = '[This PDF has no extractable text (it may be scanned images).]'
    } catch (err) {
      console.warn('PDF extraction failed:', err)
      throw new Error(`${file.name}: couldn't read this PDF.`)
    }
  } else {
    const decoded = new TextDecoder().decode(bytes)
    const capped = truncateUtf8(decoded, TEXT_INLINE_LIMIT_BYTES)
    text = capped.text
    truncated = capped.truncated
  }

  const uploaded = await uploadEncryptedFile({
    bytes,
    metadata: { name: file.name, mime, kind, ...(width ? { width } : {}), ...(height ? { height } : {}) },
    purpose: 'attachment',
    thumbnail,
    creds,
    signal,
    incognito: options.incognito,
  })
  const attachment: MessageAttachment = {
    file_id: uploaded.file_id,
    name: file.name,
    mime,
    size: bytes.byteLength,
    kind,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(uploaded.thumbnail_id ? { thumbnail_id: uploaded.thumbnail_id } : {}),
  }
  rememberAttachmentContent(uploaded.file_id, { text, truncated, dataUrl })
  return { attachment, text, truncated, dataUrl }
}
