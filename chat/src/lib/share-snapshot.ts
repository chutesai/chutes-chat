/**
 * Share snapshots: what a share link holds, how the owner's browser builds
 * and encrypts one, and how a viewer validates it.
 *
 * The snapshot is plaintext only in the browser: the owner decrypts the
 * chosen messages with their DEK, re-wraps each referenced file's key under
 * a fresh share key, and uploads the snapshot encrypted under that key.
 * The key goes into the link's fragment and nowhere else.
 */

import * as api from './api'
import { shortModelName } from './chutes-pricing'
import { decryptFileMetadata, type FileMetadata } from './file-crypto'
import {
  decodeMessagePayload,
  PAYLOAD_VERSION,
  type AttachmentKind,
  type MessagePayload,
} from './message-payload'
import { Aad, ENC_VERSION } from './encryption'
import {
  buildShareUrl,
  encryptSnapshot,
  generateShareId,
  generateShareKey,
  isWellFormedShareKey,
  rewrapFileKeyForShare,
  ShareKeyError,
  type ShareWrappedFileKey,
} from './share-crypto'
import { decryptChatTitle } from './stores/chatListStore'
import type { Message } from './types'
import { decryptMessageRow, decryptOptional, encryptText, type EncryptionCredentials } from './utils/encryptionHelper'

export const SNAPSHOT_VERSION = 1
/** Base64 snapshot ciphertext the server accepts. */
export const MAX_SNAPSHOT_CHARS = 12 * 1024 * 1024
/** Files one share may serve (the server's limit). */
export const MAX_SHARE_FILES = 2000
const CONTENT_BATCH = 200
const FILE_CONCURRENCY = 6

export type ShareScope = api.ShareScope

/** A shared file's decrypted metadata (what the owner's DEK protected). */
export type ShareFileMetadata = Omit<FileMetadata, 'thumbnail_id' | 'sha256'>

export interface ShareFileEntry extends ShareWrappedFileKey {
  file_id: string
  /** Set on a thumbnail: the file it belongs to. */
  thumbnail_of: string | null
  metadata: ShareFileMetadata
}

export interface ShareNode {
  id: string
  parent_id: string | null
  role: 'user' | 'assistant'
  model: string | null
  created_at: string
  /** The structured message payload (lib/message-payload.ts), decoded. */
  payload: MessagePayload
}

export interface ShareSnapshot {
  v: typeof SNAPSHOT_VERSION
  scope: ShareScope
  title: string | null
  created_at: string
  /** Model id → display label. */
  models: Record<string, string>
  active_leaf: string | null
  nodes: ShareNode[]
  files: ShareFileEntry[]
}

export class ShareTooLargeError extends Error {
  constructor(message = 'This chat is too large to share as one link. Share a single branch instead.') {
    super(message)
    this.name = 'ShareTooLargeError'
  }
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

interface TreeEntry {
  id: string
  parent_id: string | null
}

/**
 * The ids a share holds: root → `targetId` for a path (no siblings), every
 * message for the tree. Path order is root first; tree order is the input's.
 */
export function selectShareNodeIds(entries: TreeEntry[], scope: ShareScope, targetId: string | null): string[] {
  if (scope === 'tree') return entries.map((e) => e.id)
  if (!targetId) return []
  const byId = new Map(entries.map((e) => [e.id, e]))
  const path: string[] = []
  const seen = new Set<string>()
  let current: string | null = targetId
  while (current && byId.has(current) && !seen.has(current)) {
    seen.add(current)
    path.push(current)
    current = byId.get(current)!.parent_id
  }
  return path.reverse()
}

/** Every file a payload references (attachments and generated images). */
export function payloadFileIds(payload: Pick<MessagePayload, 'attachments' | 'images'>): string[] {
  return [
    ...(payload.attachments ?? []).map((a) => a.file_id),
    ...(payload.images ?? []).map((i) => i.file_id),
  ].filter(Boolean)
}

// ---------------------------------------------------------------------------
// Validation (viewer side)
// ---------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const KINDS = new Set<AttachmentKind>(['image', 'text', 'pdf'])

function sanitizePayload(raw: unknown): MessagePayload {
  if (typeof raw === 'string') return decodeMessagePayload(raw)
  if (!isObject(raw)) return { v: PAYLOAD_VERSION, text: '' }
  // Through the message payload decoder: unknown fields dropped, entries checked.
  return decodeMessagePayload(JSON.stringify({ ...raw, v: num(raw.v) ?? PAYLOAD_VERSION, text: typeof raw.text === 'string' ? raw.text : '' }))
}

function sanitizeFileMetadata(raw: unknown): ShareFileMetadata {
  const m = isObject(raw) ? raw : {}
  const meta: ShareFileMetadata = {
    name: str(m.name) ?? 'file',
    mime: str(m.mime) ?? 'application/octet-stream',
    size: num(m.size) ?? 0,
    kind: KINDS.has(m.kind as AttachmentKind) ? (m.kind as AttachmentKind) : 'text',
  }
  const extras = { width: num(m.width), height: num(m.height), prompt: str(m.prompt), model: str(m.model) }
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) (meta as unknown as Record<string, unknown>)[key] = value
  }
  return meta
}

/** Validate a decrypted snapshot. Throws ShareKeyError when it isn't one this app understands. */
export function parseShareSnapshot(raw: unknown): ShareSnapshot {
  if (!isObject(raw) || raw.v !== SNAPSHOT_VERSION || !Array.isArray(raw.nodes)) {
    throw new ShareKeyError('This shared chat is damaged or uses a format this app doesn’t understand.')
  }
  const createdAt = str(raw.created_at) ?? new Date(0).toISOString()
  const nodes: ShareNode[] = []
  const seen = new Set<string>()
  for (const item of raw.nodes) {
    if (!isObject(item)) continue
    const id = str(item.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    nodes.push({
      id,
      parent_id: str(item.parent_id) ?? null,
      role: item.role === 'assistant' ? 'assistant' : 'user',
      model: str(item.model) ?? null,
      created_at: str(item.created_at) ?? createdAt,
      payload: sanitizePayload(item.payload),
    })
  }
  const files: ShareFileEntry[] = []
  const seenFiles = new Set<string>()
  for (const item of Array.isArray(raw.files) ? raw.files : []) {
    if (!isObject(item)) continue
    const fileId = str(item.file_id)
    const wrapped = str(item.share_wrapped_key)
    const iv = str(item.share_wrapped_key_iv)
    if (!fileId || !wrapped || !iv || seenFiles.has(fileId)) continue
    seenFiles.add(fileId)
    files.push({
      file_id: fileId,
      share_wrapped_key: wrapped,
      share_wrapped_key_iv: iv,
      thumbnail_of: str(item.thumbnail_of) ?? null,
      metadata: sanitizeFileMetadata(item.metadata),
    })
  }
  const models: Record<string, string> = {}
  if (isObject(raw.models)) {
    for (const [id, label] of Object.entries(raw.models)) if (typeof label === 'string') models[id] = label
  }
  const activeLeaf = str(raw.active_leaf)
  return {
    v: SNAPSHOT_VERSION,
    scope: raw.scope === 'tree' ? 'tree' : 'path',
    title: str(raw.title) ?? null,
    created_at: createdAt,
    models,
    active_leaf: activeLeaf && seen.has(activeLeaf) ? activeLeaf : null,
    nodes,
    files,
  }
}

/** The snapshot's nodes as graph `Message`s (the shared payload's text as `content`). */
export function snapshotMessages(snapshot: ShareSnapshot, chatId = 'shared'): Message[] {
  return snapshot.nodes.map((node) => {
    const { v: _v, text, ...extras } = node.payload
    const message: Message = {
      id: node.id,
      chatId,
      content: text,
      sender: node.role,
      timestamp: node.created_at,
      ...(node.parent_id ? { parent_message_id: node.parent_id } : {}),
      ...(node.model ? { model: node.model } : {}),
    }
    for (const [key, value] of Object.entries(extras)) {
      if (value !== undefined) (message as unknown as Record<string, unknown>)[key] = value
    }
    return message
  })
}

// ---------------------------------------------------------------------------
// Building (owner side)
// ---------------------------------------------------------------------------

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  })
  await Promise.all(workers)
  return results
}

function stripMetadata(meta: FileMetadata): ShareFileMetadata {
  const { thumbnail_id: _t, sha256: _s, ...rest } = meta
  return rest
}

export interface BuildShareInput {
  chatId: string
  scope: ShareScope
  /** The last message of a path share; the chat's active leaf when unset. */
  targetMessageId?: string | null
  creds: EncryptionCredentials
  signal?: AbortSignal
}

export interface BuiltShare {
  snapshot: ShareSnapshot
  /** Every file the link may serve: the referenced files and their thumbnails. */
  fileIds: string[]
}

/**
 * Load, decrypt and assemble a snapshot of the chat, re-wrapping each
 * referenced file's key under `shareKey`. Files already deleted are left
 * out (the viewer shows "File deleted").
 */
export async function buildShareSnapshot(input: BuildShareInput, shareKey: CryptoKey): Promise<BuiltShare> {
  const { chatId, scope, creds, signal } = input
  const [chatRow, meta] = await Promise.all([api.getChat(chatId), api.getMessageTreeMetadata(chatId)])
  if (meta.truncated) throw new ShareTooLargeError('This chat is too large to share.')
  const entries = meta.messages.map((m) => ({ id: m.id, parent_id: m.parent_id }))
  const target = input.targetMessageId ?? meta.active_message_id
  const ids = selectShareNodeIds(entries, scope, target)
  if (ids.length === 0) throw new Error('There is nothing to share yet.')
  const metaById = new Map(meta.messages.map((m) => [m.id, m]))

  const rows = new Map<string, api.MessageContentPayload>()
  for (let i = 0; i < ids.length; i += CONTENT_BATCH) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const batch = await api.getMessageContentBatch(ids.slice(i, i + CONTENT_BATCH))
    for (const row of batch.messages) rows.set(row.id, row)
  }

  const included = new Set(ids)
  const nodes: ShareNode[] = []
  for (const id of ids) {
    const row = rows.get(id)
    const info = metaById.get(id)
    if (!row || !info) throw new Error('A message couldn’t be loaded. Try again.')
    const payload = decodeMessagePayload(await decryptMessageRow(row, chatId, creds))
    nodes.push({
      id,
      parent_id: info.parent_id && included.has(info.parent_id) ? info.parent_id : null,
      role: info.sender,
      model: info.model ?? null,
      created_at: info.timestamp,
      payload,
    })
  }

  // Files: each referenced file's record (key + metadata) and its thumbnail.
  const referenced = [...new Set(nodes.flatMap((n) => payloadFileIds(n.payload)))]
  const records = await mapLimit(referenced, FILE_CONCURRENCY, async (fileId) => {
    try {
      return await api.getFile(fileId)
    } catch (err) {
      if (err instanceof api.FileNotFoundError) return null
      throw err
    }
  })
  const files: ShareFileEntry[] = []
  const thumbnailOf = new Map<string, string>()
  const entriesFor = async (record: api.FileRecord, parent: string | null): Promise<ShareFileEntry | null> => {
    if (!record.wrapped_key || !record.wrapped_key_iv || !record.metadata_encrypted || !record.metadata_iv) return null
    const [metadata, wrapped] = await Promise.all([
      decryptFileMetadata(
        { metadata_encrypted: record.metadata_encrypted, metadata_iv: record.metadata_iv, enc_version: record.enc_version },
        record.file_id,
        creds.userId,
      ),
      rewrapFileKeyForShare({ wrapped_key: record.wrapped_key, wrapped_key_iv: record.wrapped_key_iv }, record.file_id, creds.userId, shareKey),
    ])
    return { file_id: record.file_id, ...wrapped, thumbnail_of: parent, metadata: stripMetadata(metadata) }
  }
  await mapLimit(records.filter((r): r is api.FileRecord => r !== null), FILE_CONCURRENCY, async (record) => {
    const entry = await entriesFor(record, null)
    if (!entry) return
    files.push(entry)
    if (record.thumbnail) {
      const thumb = await entriesFor(record.thumbnail, record.file_id).catch(() => null)
      if (thumb) {
        files.push(thumb)
        thumbnailOf.set(record.file_id, thumb.file_id)
      }
    }
  })
  if (files.length > MAX_SHARE_FILES) throw new ShareTooLargeError('This chat has too many files to share as one link.')

  // Point each reference at the thumbnail the link actually carries.
  for (const node of nodes) {
    node.payload = {
      ...node.payload,
      ...(node.payload.attachments ? {
        attachments: node.payload.attachments.map(({ thumbnail_id: _t, ...a }) => (
          thumbnailOf.has(a.file_id) ? { ...a, thumbnail_id: thumbnailOf.get(a.file_id) } : a
        )),
      } : {}),
      ...(node.payload.images ? {
        images: node.payload.images.map(({ thumbnail_id: _t, ...img }) => (
          thumbnailOf.has(img.file_id) ? { ...img, thumbnail_id: thumbnailOf.get(img.file_id) } : img
        )),
      } : {}),
    }
    for (const key of ['attachments', 'images', 'citations', 'tools', 'imported', 'e2e', 'search_vms'] as const) {
      if (node.payload[key] === undefined) delete node.payload[key]
    }
  }

  const models: Record<string, string> = {}
  for (const node of nodes) if (node.model) models[node.model] = shortModelName(node.model)
  const activeLeaf = scope === 'path'
    ? ids[ids.length - 1]
    : (meta.active_message_id && included.has(meta.active_message_id) ? meta.active_message_id : null)

  const snapshot: ShareSnapshot = {
    v: SNAPSHOT_VERSION,
    scope,
    title: await decryptChatTitle(chatRow, creds),
    created_at: new Date().toISOString(),
    models,
    active_leaf: activeLeaf,
    nodes,
    files,
  }
  return { snapshot, fileIds: files.map((f) => f.file_id) }
}

export interface CreateShareLinkInput extends BuildShareInput {
  /** Days until the link stops working; null = never. */
  expiresInDays: number | null
  /** The app's origin for the link (defaults to this page's). */
  origin?: string
}

export interface CreatedShareLink {
  share: api.ShareItem
  url: string
}

/** Build, encrypt and store a share; resolves the link (with the key in its fragment). */
export async function createShareLink(input: CreateShareLinkInput): Promise<CreatedShareLink> {
  const shareKey = await generateShareKey()
  const { snapshot, fileIds } = await buildShareSnapshot(input, shareKey.key)
  const encrypted = await encryptSnapshot(snapshot, shareKey.key)
  if (encrypted.snapshot_encrypted.length > MAX_SNAPSHOT_CHARS) throw new ShareTooLargeError()
  const expiresAt = input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString() : null
  // The browser picks the share id so the owner's own copy of the key,
  // under their DEK, can name it: a copy moved to another share won't open.
  // A taken id (409, vanishingly unlikely) gets one more fresh id.
  let share: api.ShareItem | null = null
  for (let attempt = 0; share === null; attempt += 1) {
    const id = generateShareId()
    const ownerKey = await encryptText(shareKey.encoded, input.creds, Aad.shareOwnerKey(id))
    try {
      share = await api.createShare({
        id,
        chat_id: input.chatId,
        scope: input.scope,
        ...encrypted,
        file_ids: fileIds,
        expires_at: expiresAt,
        owner_key_encrypted: ownerKey.encryptedContent,
        owner_key_iv: ownerKey.iv,
      })
    } catch (err) {
      if (!(err instanceof api.ApiError && err.status === 409 && attempt === 0)) throw err
      continue
    }
    // The key copy names this id; a share stored under another one could
    // never be re-copied, so it isn't kept.
    if (share.id !== id) {
      await api.revokeShare(share.id).catch(() => {})
      throw new Error('The server stored the link under another id. Try again.')
    }
  }
  const origin = input.origin ?? (typeof window !== 'undefined' ? window.location.origin : '')
  return { share, url: buildShareUrl(origin, share.id, shareKey.encoded) }
}

/**
 * The link of an existing share, from the owner's encrypted copy of its key
 * (null when there is none, it was made for another share, or it isn't a
 * well-formed share key).
 */
export async function shareLinkFromItem(
  item: Pick<api.ShareItem, 'id' | 'owner_key_encrypted' | 'owner_key_iv'>,
  creds: EncryptionCredentials,
  origin = typeof window !== 'undefined' ? window.location.origin : '',
): Promise<string | null> {
  // The server keeps no version for the owner's key copy: every copy is v3,
  // bound to its share id.
  const key = await decryptOptional(item.owner_key_encrypted, item.owner_key_iv, ENC_VERSION, creds, Aad.shareOwnerKey(item.id))
  return key && isWellFormedShareKey(key) ? buildShareUrl(origin, item.id, key) : null
}
