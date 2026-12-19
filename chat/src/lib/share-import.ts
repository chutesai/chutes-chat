/**
 * "Continue in your account": copy a shared chat into a new chat of the
 * signed-in viewer.
 *
 * Everything is re-encrypted for the viewer: each shared file is
 * downloaded, decrypted with its share-wrapped key and uploaded again as
 * the viewer's own file (new file key under their DEK); each message is
 * re-encoded with the new file ids and encrypted under their DEK, bound to
 * the new chat and message ids. The copy never references the
 * sharer's blobs. A file the share no longer serves keeps its entry (it
 * renders "File deleted").
 *
 * Messages are stored with the import time: the sharer chose the
 * snapshot's timestamps, so they never reach the server as metadata. Each
 * message keeps its original time inside its ciphertext (`imported`).
 */

import * as api from './api'
import { Aad, ENC_VERSION } from './encryption'
import { uploadEncryptedFile } from './file-upload'
import type { MessagePayload } from './message-payload'
import type { SharedFileStore } from './share-files'
import { payloadFileIds, type ShareNode, type ShareSnapshot } from './share-snapshot'
import { encryptMessageContent, encryptText, type EncryptionCredentials } from './utils/encryptionHelper'

const FILE_CONCURRENCY = 3
const MAX_TITLE_LENGTH = 120

export interface ImportProgress {
  stage: 'files' | 'messages'
  done: number
  total: number
}

export interface ImportSharedChatInput {
  snapshot: ShareSnapshot
  files: SharedFileStore
  creds: EncryptionCredentials
  onProgress?: (progress: ImportProgress) => void
}

interface NewFile {
  file_id: string
  thumbnail_id?: string
}

/** Parents before children; siblings oldest first. */
export function orderParentsFirst(nodes: ShareNode[]): ShareNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const children = new Map<string | null, ShareNode[]>()
  for (const node of nodes) {
    const parent = node.parent_id && byId.has(node.parent_id) ? node.parent_id : null
    const list = children.get(parent) ?? []
    list.push(node)
    children.set(parent, list)
  }
  const byTime = (a: ShareNode, b: ShareNode) =>
    (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0) || a.id.localeCompare(b.id)
  const out: ShareNode[] = []
  const queue: (string | null)[] = [null]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const parent = queue.shift()!
    for (const child of (children.get(parent) ?? []).sort(byTime)) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      out.push(child)
      queue.push(child.id)
    }
  }
  return out
}

/** The payload with every file reference pointing at the viewer's copies. */
export function remapPayloadFiles(payload: MessagePayload, files: Map<string, NewFile>): MessagePayload {
  const out: MessagePayload = { ...payload }
  if (payload.attachments) {
    out.attachments = payload.attachments.map(({ thumbnail_id: _t, ...a }) => {
      const copy = files.get(a.file_id)
      if (!copy) return a
      return { ...a, file_id: copy.file_id, ...(copy.thumbnail_id ? { thumbnail_id: copy.thumbnail_id } : {}) }
    })
  }
  if (payload.images) {
    out.images = payload.images.map(({ thumbnail_id: _t, ...img }) => {
      const copy = files.get(img.file_id)
      const editOf = img.edit_of ? files.get(img.edit_of)?.file_id ?? img.edit_of : undefined
      const base = { ...img, ...(editOf ? { edit_of: editOf } : {}) }
      if (!copy) return base
      return { ...base, file_id: copy.file_id, ...(copy.thumbnail_id ? { thumbnail_id: copy.thumbnail_id } : {}) }
    })
  }
  return out
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++])
  }))
}

/** Copy the shared chat into a new chat of the viewer's. Resolves the new chat's id. */
export async function importSharedChat({ snapshot, files, creds, onProgress }: ImportSharedChatInput): Promise<{ chatId: string }> {
  const uploaded: string[] = []
  let chatId: string | null = null
  try {
    const title = (snapshot.title ?? '').trim().slice(0, MAX_TITLE_LENGTH)
    const chat = await api.createChat({ model_settings: null })
    chatId = chat.id
    // The title names its chat, so it is written once the chat exists.
    if (title) {
      const encryptedTitle = await encryptText(title, creds, Aad.title(chat.id))
      await api.updateChatTitle(chat.id, {
        title_encrypted: encryptedTitle.encryptedContent,
        title_iv: encryptedTitle.iv,
        title_enc_version: ENC_VERSION,
      })
    }

    // Files: download, decrypt with the share's key, upload as the viewer's own.
    const generated = new Set(snapshot.nodes.flatMap((n) => (n.payload.images ?? []).map((i) => i.file_id)))
    const referenced = [...new Set(snapshot.nodes.flatMap((n) => payloadFileIds(n.payload)))].filter((id) => files.has(id))
    const copies = new Map<string, NewFile>()
    let filesDone = 0
    onProgress?.({ stage: 'files', done: 0, total: referenced.length })
    await mapLimit(referenced, FILE_CONCURRENCY, async (fileId) => {
      try {
        const { bytes, metadata } = await files.bytes(fileId)
        const thumbEntry = files.thumbnailOf(fileId)
        const thumb = thumbEntry ? await files.bytes(thumbEntry.file_id).catch(() => null) : null
        const result = await uploadEncryptedFile({
          bytes,
          metadata: {
            name: metadata.name,
            mime: metadata.mime,
            kind: metadata.kind,
            ...(metadata.width ? { width: metadata.width } : {}),
            ...(metadata.height ? { height: metadata.height } : {}),
            ...(metadata.prompt ? { prompt: metadata.prompt } : {}),
            ...(metadata.model ? { model: metadata.model } : {}),
          },
          purpose: generated.has(fileId) ? 'generated' : 'attachment',
          thumbnail: thumb ? {
            bytes: thumb.bytes,
            width: thumb.metadata.width ?? 0,
            height: thumb.metadata.height ?? 0,
            mime: thumb.metadata.mime,
          } : null,
          creds,
        })
        uploaded.push(result.file_id)
        copies.set(fileId, { file_id: result.file_id, ...(result.thumbnail_id ? { thumbnail_id: result.thumbnail_id } : {}) })
      } catch (err) {
        // Deleted since it was shared: the copy shows "File deleted".
        if (!(err instanceof api.FileNotFoundError)) throw err
      } finally {
        filesDone += 1
        onProgress?.({ stage: 'files', done: filesDone, total: referenced.length })
      }
    })

    // Messages, parents first (siblings in their original order), stored
    // now: the original time goes inside the ciphertext only.
    const ordered = orderParentsFirst(snapshot.nodes)
    const ids = new Map<string, string>()
    let lastStored: string | null = null
    for (const [index, node] of ordered.entries()) {
      const payload = remapPayloadFiles(node.payload, copies)
      // The sharer's verification records (the reply's instance and its search VMs) describe what the sharer's browser
      // checked; the copy is the importer's, so it carries none and its replies show no verification.
      const { v: _v, text, e2e: _e2e, search_vms: _searchVms, ...extras } = payload
      const imported = extras.imported ?? (Number.isNaN(Date.parse(node.created_at)) ? undefined : { created_at: node.created_at })
      const clientId = crypto.randomUUID()
      const encrypted = await encryptMessageContent(
        text,
        { ...extras, ...(imported ? { imported } : {}) },
        creds,
        { chatId: chat.id, messageId: clientId },
      )
      const ownFiles = payloadFileIds(payload).filter((id) => uploaded.includes(id))
      const stored = await api.storeMessage({
        chatId: chat.id,
        sender: node.role,
        encryptedContent: encrypted.encryptedContent,
        iv: encrypted.iv,
        salt: '',
        enc_version: ENC_VERSION,
        ...(node.model ? { model: node.model } : {}),
        ...(node.parent_id && ids.has(node.parent_id) ? { parent_message_id: ids.get(node.parent_id) } : {}),
        client_id: clientId,
        ...(ownFiles.length ? { file_ids: [...new Set(ownFiles)] } : {}),
      })
      ids.set(node.id, stored.id)
      lastStored = stored.id
      onProgress?.({ stage: 'messages', done: index + 1, total: ordered.length })
    }

    // The shared branch is the copy's active one.
    const leaf = snapshot.active_leaf ? ids.get(snapshot.active_leaf) : undefined
    if (leaf && leaf !== lastStored) await api.activateReroll(leaf)
    return { chatId: chat.id }
  } catch (err) {
    // Leave nothing half-copied behind: the chat (and the files its
    // messages link), then any upload no message linked yet.
    if (chatId) await api.deleteChat(chatId).catch(() => {})
    await Promise.all(uploaded.map((id) => api.deleteFile(id).catch(() => {})))
    throw err
  }
}
