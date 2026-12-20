/**
 * Files attached in the composer, per draft key ('new' or a chat id). In
 * memory only (they are plaintext until encrypted, and drafts never leave
 * this browser): each file is read, thumbnailed and extracted, then
 * encrypted and uploaded right away, so Send only has to wait for whatever
 * is still in flight. Removing a chip deletes its uploaded file; a sent
 * file stays (the message links it). The incognito draft's files
 * (INCOGNITO_DRAFT_KEY) are kept in memory instead of uploaded.
 */

import { create } from 'zustand'
import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import {
  attachmentRejection,
  classifyFile,
  MAX_ATTACHMENTS_PER_MESSAGE,
  prepareAndUploadAttachment,
  type ReadyAttachment,
} from '@/lib/attachments'
import { INCOGNITO_DRAFT_KEY } from '@/lib/incognito'
import type { AttachmentKind } from '@/lib/message-payload'
import type { EncryptionCredentials } from '@/lib/utils/encryptionHelper'

export type ComposerAttachmentStatus = 'processing' | 'ready' | 'error'

export interface ComposerAttachment {
  localId: string
  name: string
  size: number
  mime: string
  kind: AttachmentKind
  status: ComposerAttachmentStatus
  error?: string
  /** A local object URL of the picked image, for the chip (memory only). */
  previewUrl?: string
  ready?: ReadyAttachment
}

interface ComposerAttachmentsState {
  byKey: Record<string, ComposerAttachment[]>
  set: (key: string, list: ComposerAttachment[]) => void
  patch: (key: string, localId: string, patch: Partial<ComposerAttachment>) => void
  reset: () => void
}

const EMPTY: ComposerAttachment[] = []
const controllers = new Map<string, AbortController>()
const pending = new Map<string, Promise<void>>()

export const useComposerAttachmentsStore = create<ComposerAttachmentsState>((set) => ({
  byKey: {},
  set: (key, list) => set((state) => {
    const byKey = { ...state.byKey }
    if (list.length === 0) delete byKey[key]
    else byKey[key] = list
    return { byKey }
  }),
  patch: (key, localId, patch) => set((state) => {
    const list = state.byKey[key]
    if (!list) return state
    return { byKey: { ...state.byKey, [key]: list.map((a) => (a.localId === localId ? { ...a, ...patch } : a)) } }
  }),
  reset: () => {
    for (const controller of controllers.values()) controller.abort()
    controllers.clear()
    pending.clear()
    set((state) => {
      for (const list of Object.values(state.byKey)) for (const a of list) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl)
      return { byKey: {} }
    })
  },
}))

export function useComposerAttachments(key: string): ComposerAttachment[] {
  return useComposerAttachmentsStore((s) => s.byKey[key] ?? EMPTY)
}

export function getComposerAttachments(key: string): ComposerAttachment[] {
  return useComposerAttachmentsStore.getState().byKey[key] ?? EMPTY
}

/**
 * Attach files to a draft. Returns the reasons for any file that was
 * refused (type, size, too many, images only).
 */
export function addComposerFiles(
  key: string,
  files: File[],
  creds: EncryptionCredentials,
  options: { imagesOnly?: boolean } = {},
): string[] {
  const store = useComposerAttachmentsStore.getState()
  const current = store.byKey[key] ?? EMPTY
  const rejections: string[] = []
  const added: ComposerAttachment[] = []
  for (const file of files) {
    const rejection = attachmentRejection(file)
    if (rejection) {
      rejections.push(rejection)
      continue
    }
    const classified = classifyFile(file)!
    if (options.imagesOnly && classified.kind !== 'image') {
      rejections.push(`${file.name}: image mode only takes images (to edit them).`)
      continue
    }
    if (current.length + added.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      rejections.push(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`)
      break
    }
    const localId = crypto.randomUUID()
    added.push({
      localId,
      name: file.name,
      size: file.size,
      mime: classified.mime,
      kind: classified.kind,
      status: 'processing',
      previewUrl: classified.kind === 'image' ? URL.createObjectURL(file) : undefined,
    })
    const controller = new AbortController()
    controllers.set(localId, controller)
    const work = prepareAndUploadAttachment(file, creds, controller.signal, { incognito: key === INCOGNITO_DRAFT_KEY })
      .then((ready) => {
        if (controller.signal.aborted) {
          void api.deleteFile(ready.attachment.file_id).catch(() => {})
          return
        }
        useComposerAttachmentsStore.getState().patch(key, localId, { status: 'ready', ready })
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        console.warn('Attachment failed:', err)
        useComposerAttachmentsStore.getState().patch(key, localId, {
          status: 'error',
          error: err instanceof Error ? err.message : 'Upload failed',
        })
      })
      .finally(() => {
        controllers.delete(localId)
        pending.delete(localId)
      })
    pending.set(localId, work)
  }
  if (added.length > 0) store.set(key, [...current, ...added])
  return rejections
}

/** Remove a chip: abort its processing and delete what was uploaded. */
export function removeComposerAttachment(key: string, localId: string): void {
  const store = useComposerAttachmentsStore.getState()
  const list = store.byKey[key] ?? EMPTY
  const item = list.find((a) => a.localId === localId)
  if (!item) return
  controllers.get(localId)?.abort()
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
  if (item.ready) void api.deleteFile(item.ready.attachment.file_id).catch(() => {})
  store.set(key, list.filter((a) => a.localId !== localId))
}

/** Remove every chip of a draft (the incognito chat ended): abort what is processing and delete what was kept. */
export function clearComposerAttachments(key: string): void {
  for (const item of getComposerAttachments(key)) removeComposerAttachment(key, item.localId)
}

/** Wait until every attachment of the draft finished processing. */
export async function settleComposerAttachments(key: string): Promise<ComposerAttachment[]> {
  const ids = getComposerAttachments(key).map((a) => a.localId)
  await Promise.all(ids.map((id) => pending.get(id)).filter(Boolean))
  return getComposerAttachments(key)
}

/**
 * Hand the draft's attachments to a send: clears the chips without deleting
 * the files (the message links them). `restore` puts them back if the send
 * didn't go out.
 */
export function takeComposerAttachments(key: string): { items: ComposerAttachment[]; restore: (intoKey?: string) => void } {
  const items = getComposerAttachments(key)
  useComposerAttachmentsStore.getState().set(key, [])
  return {
    items,
    restore: (intoKey = key) => {
      if (items.length === 0) return
      const existing = getComposerAttachments(intoKey)
      useComposerAttachmentsStore.getState().set(intoKey, [...items, ...existing])
    },
  }
}

/** After a successful send: release the chips' local previews. */
export function releaseComposerAttachments(items: ComposerAttachment[]): void {
  for (const a of items) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl)
}

if (typeof window !== 'undefined') auth.onAuthCleared(() => useComposerAttachmentsStore.getState().reset())
