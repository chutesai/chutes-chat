/**
 * The local chat search index: MiniSearch over the decrypted chat titles
 * and message text, with reasoning, citation titles and attachment names at
 * a lower weight. Nothing searchable ever reaches the server: the index is
 * serialised, AES-GCM encrypted with the DEK (associated data
 * `chutes-chat/v3/search_index/<user>/-`), and kept in IndexedDB under
 * `chutes-chat:index:<userId>`.
 */

import MiniSearch, { type SearchResult } from 'minisearch'
import { Aad, EncryptionLockedError, EncryptionService } from '@/lib/encryption'
import type { Message } from '@/lib/types'
import { extractThinkingContent } from '@/lib/utils/thinkingContent'
import { plainTextPreview } from '@/lib/chat-preview'
import { idbDelete, idbGet, idbSet, SEARCH_INDEX_KEY_PREFIX } from './idb'

export const INDEX_KEY_PREFIX = SEARCH_INDEX_KEY_PREFIX
export const indexKey = (userId: string) => `${INDEX_KEY_PREFIX}${userId}`
// The stored format. An index stored with any other version is discarded and rebuilt.
const FORMAT_VERSION = 3

export interface SearchDoc {
  id: string
  kind: 'message' | 'title'
  chatId: string
  messageId?: string
  sender?: 'user' | 'assistant'
  model?: string
  timestamp?: string
  title?: string
  text: string
  reasoning?: string
  extra?: string
}

interface IndexMeta {
  /** Chats whose active path the backfill decrypted, with the activity it saw. */
  chats: Record<string, { lastActivity: string | null }>
  /** Doc ids per chat (deleting a chat removes them). */
  docs: Record<string, string[]>
}

interface StoredIndex {
  v: number
  iv: Uint8Array
  ct: ArrayBuffer
}

const OPTIONS = {
  idField: 'id',
  fields: ['title', 'text', 'reasoning', 'extra'],
  storeFields: ['kind', 'chatId', 'messageId', 'sender', 'model', 'timestamp', 'title', 'text'],
  searchOptions: {
    boost: { title: 2, text: 1, extra: 0.5, reasoning: 0.3 },
    prefix: true,
    fuzzy: 0.15,
    combineWith: 'AND' as const,
  },
}

export interface SearchHit {
  id: string
  kind: 'message' | 'title'
  chatId: string
  messageId?: string
  sender?: 'user' | 'assistant'
  model?: string
  timestamp?: string
  text: string
  title?: string
  terms: string[]
  score: number
}

/** Markdown → one line of plain text, never truncated (the index keeps the whole message). */
function toPlainText(markdown: string): string {
  return plainTextPreview(markdown, Number.MAX_SAFE_INTEGER)
}

/** Fields indexed for a message (empty text and no extras: not indexed). */
export function messageToDoc(chatId: string, message: Message): SearchDoc | null {
  const { cleanContent, thinkingContent } = extractThinkingContent(message.content || '')
  const extra = [
    ...(message.citations ?? []).map((c) => c.title || ''),
    ...(message.attachments ?? []).map((a) => a.name),
    ...(message.images ?? []).map((i) => i.prompt),
  ].filter(Boolean).join(' \n ')
  // Indexed and shown as plain text: snippets and highlights are computed on
  // the same string the user reads, without markdown syntax.
  const text = toPlainText(cleanContent)
  const reasoning = thinkingContent ? toPlainText(thinkingContent) || undefined : undefined
  if (!text && !extra && !reasoning) return null
  return {
    id: `m:${message.id}`,
    kind: 'message',
    chatId,
    messageId: message.id,
    sender: message.sender,
    model: message.model,
    timestamp: message.timestamp,
    text,
    ...(reasoning ? { reasoning } : {}),
    ...(extra ? { extra } : {}),
  }
}

export class LocalSearchIndex {
  private mini: MiniSearch<SearchDoc>
  private meta: IndexMeta = { chats: {}, docs: {} }
  /** Indexed values per doc id, to skip unchanged upserts cheaply. */
  private signatures = new Map<string, string>()
  private dirty = false
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private listeners = new Set<() => void>()

  constructor(public readonly userId: string, private readonly saveDelayMs = 2000) {
    this.mini = new MiniSearch<SearchDoc>(OPTIONS)
  }

  get documentCount(): number {
    return this.mini.documentCount
  }

  get indexedChatCount(): number {
    return Object.keys(this.meta.chats).length
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed() {
    this.dirty = true
    for (const listener of this.listeners) listener()
    this.scheduleSave()
  }

  private signature(doc: SearchDoc): string {
    return `${doc.title ?? ''}\u0000${doc.text}\u0000${doc.reasoning ?? ''}\u0000${doc.extra ?? ''}`
  }

  private put(doc: SearchDoc): boolean {
    const sig = this.signature(doc)
    if (this.signatures.get(doc.id) === sig) return false
    if (this.mini.has(doc.id)) this.mini.discard(doc.id)
    this.mini.add(doc)
    this.signatures.set(doc.id, sig)
    const list = this.meta.docs[doc.chatId] ?? (this.meta.docs[doc.chatId] = [])
    if (!list.includes(doc.id)) list.push(doc.id)
    return true
  }

  private drop(docId: string): boolean {
    if (!this.mini.has(docId)) return false
    const stored = this.mini.getStoredFields(docId) as { chatId?: string } | undefined
    this.mini.discard(docId)
    this.signatures.delete(docId)
    const chatId = stored?.chatId
    if (chatId && this.meta.docs[chatId]) this.meta.docs[chatId] = this.meta.docs[chatId].filter((id) => id !== docId)
    return true
  }

  /** Index (or re-index) a decrypted message. */
  upsertMessage(chatId: string, message: Message): boolean {
    const doc = messageToDoc(chatId, message)
    const changed = doc ? this.put(doc) : this.drop(`m:${message.id}`)
    if (changed) this.changed()
    return changed
  }

  upsertMessages(chatId: string, messages: Message[]): number {
    let count = 0
    for (const message of messages) {
      const doc = messageToDoc(chatId, message)
      if (doc ? this.put(doc) : this.drop(`m:${message.id}`)) count += 1
    }
    if (count > 0) this.changed()
    return count
  }

  /** Index a chat's decrypted title (null/blank removes it). */
  upsertTitle(chatId: string, title: string | null | undefined): void {
    const id = `t:${chatId}`
    const clean = title?.trim()
    const changed = clean
      ? this.put({ id, kind: 'title', chatId, title: clean, text: '' })
      : this.drop(id)
    if (changed) this.changed()
  }

  removeMessages(messageIds: Iterable<string>): void {
    let changed = false
    for (const id of messageIds) changed = this.drop(`m:${id}`) || changed
    if (changed) this.changed()
  }

  removeChat(chatId: string): void {
    const ids = this.meta.docs[chatId] ?? []
    for (const id of [...ids]) this.drop(id)
    delete this.meta.docs[chatId]
    delete this.meta.chats[chatId]
    this.changed()
  }

  isChatIndexed(chatId: string, lastActivity: string | null | undefined): boolean {
    const entry = this.meta.chats[chatId]
    return Boolean(entry && entry.lastActivity === (lastActivity ?? null))
  }

  markChatIndexed(chatId: string, lastActivity: string | null | undefined): void {
    this.meta.chats[chatId] = { lastActivity: lastActivity ?? null }
    this.dirty = true
    this.scheduleSave()
  }

  search(query: string, limit = 40): SearchHit[] {
    const q = query.trim()
    if (!q) return []
    const results = this.mini.search(q) as Array<SearchResult & Partial<SearchDoc>>
    return results.slice(0, limit).map((r) => ({
      id: String(r.id),
      kind: (r.kind as SearchHit['kind']) ?? 'message',
      chatId: r.chatId as string,
      messageId: r.messageId,
      sender: r.sender,
      model: r.model,
      timestamp: r.timestamp,
      text: (r.text as string) ?? '',
      title: r.title,
      terms: r.terms,
      score: r.score,
    }))
  }

  scheduleSave(): void {
    if (this.disposed || this.saveDelayMs < 0) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.save()
    }, this.saveDelayMs)
  }

  /** Encrypt the serialised index with the DEK and write it to IndexedDB. */
  async save(): Promise<boolean> {
    if (this.disposed || !this.dirty) return false
    if (!EncryptionService.getCachedDek(this.userId)) return false
    const plaintext = new TextEncoder().encode(JSON.stringify({ v: FORMAT_VERSION, index: this.mini, meta: this.meta }))
    const { iv, ciphertext } = await EncryptionService.encryptBytes(plaintext, this.userId, Aad.searchIndex())
    if (this.disposed) return false
    const ct = ciphertext.buffer.slice(ciphertext.byteOffset, ciphertext.byteOffset + ciphertext.byteLength) as ArrayBuffer
    await idbSet(indexKey(this.userId), { v: FORMAT_VERSION, iv, ct } satisfies StoredIndex)
    this.dirty = false
    return true
  }

  /**
   * Load the persisted index. An index that doesn't decrypt (another DEK:
   * a PIN reset elsewhere) or doesn't parse is dropped and rebuilt.
   */
  async load(): Promise<'loaded' | 'empty' | 'discarded'> {
    const stored = await idbGet<StoredIndex>(indexKey(this.userId))
    if (!stored || !stored.ct || !stored.iv) return 'empty'
    if (!EncryptionService.getCachedDek(this.userId)) throw new EncryptionLockedError()
    try {
      if (stored.v !== FORMAT_VERSION) throw new Error('index format changed')
      const plain = await EncryptionService.decryptBytes(
        { iv: new Uint8Array(stored.iv), ciphertext: new Uint8Array(stored.ct) },
        this.userId,
        Aad.searchIndex(),
      )
      const parsed = JSON.parse(new TextDecoder().decode(plain)) as { v: number; index: unknown; meta: IndexMeta }
      if (parsed.v !== FORMAT_VERSION) throw new Error('index format changed')
      this.mini = MiniSearch.loadJS<SearchDoc>(parsed.index as Parameters<typeof MiniSearch.loadJS>[0], OPTIONS)
      this.meta = { chats: parsed.meta?.chats ?? {}, docs: parsed.meta?.docs ?? {} }
      this.signatures.clear()
      for (const ids of Object.values(this.meta.docs)) {
        for (const id of ids) {
          const fields = this.mini.getStoredFields(id) as Partial<SearchDoc> | undefined
          // Reasoning/extra aren't stored: a reload re-indexes changed messages once.
          if (fields) this.signatures.set(id, `${fields.title ?? ''}\u0000${fields.text ?? ''}\u0000?`)
        }
      }
      return 'loaded'
    } catch (err) {
      console.warn('Discarding the local search index (it no longer decrypts or parses):', err)
      await idbDelete(indexKey(this.userId))
      return 'discarded'
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = null
    this.listeners.clear()
  }
}

// ---------------------------------------------------------------------------
// Snippets
// ---------------------------------------------------------------------------

export interface SnippetPart {
  text: string
  highlight: boolean
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * A window of `text` around the first match, split into highlighted and
 * plain parts (rendered as text, never as HTML).
 */
export function makeSnippet(text: string, terms: string[], radius = 80): SnippetPart[] {
  const flat = text.replace(/\s+/g, ' ').trim()
  const words = [...new Set(terms.map((t) => t.trim()).filter((t) => t.length > 0))].sort((a, b) => b.length - a.length)
  if (!flat) return []
  if (words.length === 0) return [{ text: flat.length > radius * 2 ? `${flat.slice(0, radius * 2)}…` : flat, highlight: false }]
  const pattern = new RegExp(`(${words.map(escapeRegExp).join('|')})`, 'gi')
  const first = flat.search(pattern)
  const start = first <= radius ? 0 : first - radius
  const end = Math.min(flat.length, (first < 0 ? 0 : first) + radius * 2)
  let window = flat.slice(start, end)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < flat.length ? '…' : ''
  window = `${prefix}${window}${suffix}`
  const parts: SnippetPart[] = []
  let last = 0
  for (const match of window.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > last) parts.push({ text: window.slice(last, index), highlight: false })
    parts.push({ text: match[0], highlight: true })
    last = index + match[0].length
  }
  if (last < window.length) parts.push({ text: window.slice(last), highlight: false })
  return parts
}
