/**
 * Collects what a streaming reply carries besides text: live tool status,
 * citations, and generated images. Each image frame is shown at once (from
 * memory, under a temporary id), then encrypted and uploaded
 * (`purpose: "generated"`); the reply is stored with the uploaded images
 * only, so `settle()` waits for the uploads. An incognito chat's images are
 * kept in this page's memory instead (lib/file-upload.ts).
 */

import * as api from '@/lib/api'
import { primeDecryptedFile, forgetFile } from '@/lib/file-decryption'
import { uploadEncryptedFile } from '@/lib/file-upload'
import { inspectImage } from '@/lib/media'
import { MAX_SEARCH_VM_RECORDS, type Citation, type E2ERecord, type MessageExtras, type MessageImage, type SearchVmRecord, type ToolRecord } from '@/lib/message-payload'
import { base64ToBytes } from '@/lib/utils/base64'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'

export const LOCAL_FILE_PREFIX = 'local:'

export interface ReplyExtrasCollector {
  onToolStatus: (frame: api.ToolStatusFrame) => void
  onCitations: (sources: api.CitationSource[]) => void
  onImage: (frame: api.ImageFrame) => void
  /** The reply ran end-to-end encrypted: what served it (stored inside the reply's ciphertext). */
  onE2E: (record: E2ERecord) => void
  /** A web search VM the turn used (one record per VM; stored inside the reply's ciphertext). */
  onSearchVm: (record: SearchVmRecord) => void
  /** The extras so far (images may still have temporary ids). */
  current: () => MessageExtras
  /** Wait for image uploads; resolves the extras to store (uploaded images only). */
  settle: () => Promise<MessageExtras>
  /** The reply was discarded: delete what was uploaded for it. */
  discard: () => void
  hasImages: () => boolean
  /** An image failed to upload (shown as a warning by the caller). */
  uploadFailures: () => number
}

function extensionFor(mime: string): string {
  const sub = mime.split('/')[1] ?? 'png'
  return sub === 'jpeg' ? 'jpg' : sub.replace(/[^a-z0-9]/gi, '') || 'png'
}

export function createReplyExtrasCollector(options: {
  creds: EncryptionCredentials
  /** The reply is an incognito chat's: its images are kept in memory, never uploaded. */
  incognito?: boolean
  /** Called after every change with the current extras (write them to the streaming node). */
  onUpdate: (extras: MessageExtras) => void
}): ReplyExtrasCollector {
  const tools: ToolRecord[] = []
  let citations: Citation[] = []
  let images: MessageImage[] = []
  let e2e: E2ERecord | null = null
  let searchVms: SearchVmRecord[] = []
  const uploads: Promise<void>[] = []
  const uploadedIds: string[] = []
  let failures = 0
  let discarded = false

  const snapshot = (): MessageExtras => ({
    ...(tools.length ? { tools: tools.map((t) => ({ ...t })) } : {}),
    ...(citations.length ? { citations: [...citations] } : {}),
    ...(images.length ? { images: [...images] } : {}),
    ...(e2e ? { e2e: { ...e2e } } : {}),
    ...(searchVms.length ? { search_vms: searchVms.map((record) => ({ ...record })) } : {}),
  })
  const changed = () => options.onUpdate(snapshot())

  return {
    onToolStatus(frame) {
      // A status update for a running call of the same tool and query updates it in place.
      const existing = [...tools].reverse().find((t) => t.type === frame.tool && (t.query ?? '') === (frame.query ?? '') && t.status === 'running')
      const error = frame.status === 'error' && frame.error ? { error: frame.error } : {}
      if (existing) Object.assign(existing, { status: frame.status }, error)
      else tools.push({ type: frame.tool, status: frame.status, ...(frame.query ? { query: frame.query } : {}), ...error })
      changed()
    },
    onCitations(sources) {
      const seen = new Set(citations.map((c) => c.url))
      for (const source of sources) {
        if (seen.has(source.url)) continue
        seen.add(source.url)
        citations = [...citations, source]
      }
      changed()
    },
    onImage(frame) {
      let bytes: Uint8Array
      try {
        bytes = base64ToBytes(frame.b64)
      } catch {
        failures += 1
        return
      }
      const tempId = `${LOCAL_FILE_PREFIX}${crypto.randomUUID()}`
      const index = images.length
      const name = `image-${index + 1}.${extensionFor(frame.mime)}`
      primeDecryptedFile(tempId, bytes, { name, mime: frame.mime, size: bytes.byteLength, kind: 'image', width: frame.width, height: frame.height })
      images = [...images, {
        file_id: tempId,
        prompt: frame.prompt,
        model: frame.model,
        mime: frame.mime,
        ...(frame.width ? { width: frame.width } : {}),
        ...(frame.height ? { height: frame.height } : {}),
        ...(frame.edit_of ? { edit_of: frame.edit_of } : {}),
      }]
      changed()
      uploads.push((async () => {
        try {
          const info = await inspectImage(new Blob([bytes as BlobPart], { type: frame.mime }))
          const width = frame.width ?? info?.width
          const height = frame.height ?? info?.height
          const uploaded = await uploadEncryptedFile({
            bytes,
            metadata: { name, mime: frame.mime, kind: 'image', ...(width ? { width } : {}), ...(height ? { height } : {}), prompt: frame.prompt, model: frame.model },
            purpose: 'generated',
            thumbnail: info?.thumbnail ?? null,
            creds: options.creds,
            incognito: options.incognito,
          })
          uploadedIds.push(uploaded.file_id)
          if (discarded) {
            void api.deleteFile(uploaded.file_id).catch(() => {})
            forgetFile(tempId)
            return
          }
          images = images.map((image) => (image.file_id === tempId
            ? {
                ...image,
                file_id: uploaded.file_id,
                ...(width ? { width } : {}),
                ...(height ? { height } : {}),
                ...(uploaded.thumbnail_id ? { thumbnail_id: uploaded.thumbnail_id } : {}),
              }
            : image))
          forgetFile(tempId)
          changed()
        } catch (err) {
          console.error('Failed to save a generated image:', err)
          failures += 1
          images = images.filter((image) => image.file_id !== tempId)
          forgetFile(tempId)
          if (!discarded) changed()
        }
      })())
    },
    onE2E(record) {
      e2e = record
      changed()
    },
    onSearchVm(record) {
      // One record per VM: a later search through the same instance replaces its record.
      searchVms = [...searchVms.filter((item) => item.instance_id !== record.instance_id || item.endpoint_id !== record.endpoint_id), record].slice(-MAX_SEARCH_VM_RECORDS)
      changed()
    },
    current: snapshot,
    async settle() {
      await Promise.allSettled(uploads)
      const final = snapshot()
      if (final.images) {
        final.images = final.images.filter((image) => !image.file_id.startsWith(LOCAL_FILE_PREFIX))
        if (final.images.length === 0) delete final.images
      }
      return final
    },
    discard() {
      discarded = true
      for (const id of uploadedIds) void api.deleteFile(id).catch(() => {})
      void Promise.allSettled(uploads).then(() => {
        for (const id of uploadedIds) void api.deleteFile(id).catch(() => {})
      })
    },
    hasImages: () => images.length > 0,
    uploadFailures: () => failures,
  }
}
