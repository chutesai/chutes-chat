/**
 * Keeps the local search index current:
 *
 * - messages are indexed as they're decrypted, created, edited or continued:
 *   one debounced subscription to the message graph picks up every stored,
 *   loaded node whatever path put it there;
 * - chat titles from the (decrypted) chat list;
 * - deletes remove documents (explicit events: a node leaving the graph on
 *   a chat switch isn't a delete);
 * - a background backfill decrypts each chat's active path, newest chats
 *   first, paced, paused while the tab is hidden, and stoppable;
 * - everything is dropped on sign-out and PIN reset (auth cleared);
 * - an incognito chat is never indexed (lib/incognito.ts).
 */

import { create } from 'zustand'
import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { useChatListStore, decryptChatTitle } from '@/lib/stores/chatListStore'
import { isIncognitoChatId } from '@/lib/incognito'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import type { Message } from '@/lib/types'
import { decryptMessages, type EncryptionCredentials } from '@/lib/utils/encryptionHelper'
import { idbDeletePrefix } from './idb'
import { onChatDeleted, onMessagesDeleted } from './search-events'
import { INDEX_KEY_PREFIX, LocalSearchIndex } from './search-index'

export interface SearchStatus {
  ready: boolean
  backfilling: boolean
  /** Chats whose active path has been indexed. */
  indexedChats: number
  /** Chats seen by the backfill so far. */
  seenChats: number
  documentCount: number
}

const INITIAL_STATUS: SearchStatus = { ready: false, backfilling: false, indexedChats: 0, seenChats: 0, documentCount: 0 }

export const useSearchStatusStore = create<SearchStatus & { set: (s: Partial<SearchStatus>) => void; reset: () => void }>((set) => ({
  ...INITIAL_STATUS,
  set: (s) => set(s),
  reset: () => set(INITIAL_STATUS),
}))

interface ActiveSearch {
  index: LocalSearchIndex
  creds: EncryptionCredentials
  cleanups: Array<() => void>
  backfill: AbortController
}

let active: ActiveSearch | null = null

export function getLocalSearchIndex(): LocalSearchIndex | null {
  return active?.index ?? null
}

function publish(index: LocalSearchIndex, patch: Partial<SearchStatus> = {}) {
  if (active?.index !== index) return
  useSearchStatusStore.getState().set({ documentCount: index.documentCount, indexedChats: index.indexedChatCount, ...patch })
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve()
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => {
    clearTimeout(timer)
    resolve()
  }, { once: true })
})

function whenVisible(signal: AbortSignal): Promise<void> {
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return Promise.resolve()
  return new Promise((resolve) => {
    const onChange = () => {
      if (document.visibilityState !== 'hidden' || signal.aborted) {
        document.removeEventListener('visibilitychange', onChange)
        resolve()
      }
    }
    document.addEventListener('visibilitychange', onChange)
    signal.addEventListener('abort', onChange, { once: true })
  })
}

/**
 * Decrypt and index every chat's active path, newest activity first,
 * skipping chats already indexed at their current activity.
 */
export async function runSearchBackfill(options: {
  index: LocalSearchIndex
  creds: EncryptionCredentials
  signal: AbortSignal
  delayMs?: number
  pageSize?: number
  onProgress?: (seen: number) => void
}): Promise<void> {
  const { index, creds, signal } = options
  const delayMs = options.delayMs ?? 300
  const pageSize = options.pageSize ?? 50
  let skip = 0
  let seen = 0
  while (!signal.aborted) {
    const rows = await api.getChats({ skip, limit: pageSize })
    for (const row of rows) {
      if (signal.aborted) return
      await whenVisible(signal)
      if (signal.aborted) return
      seen += 1
      const title = await decryptChatTitle(row, creds)
      index.upsertTitle(row.id, title)
      if (!index.isChatIndexed(row.id, row.last_activity)) {
        try {
          const response = await api.getEncryptedMessages(row.id)
          const { messages } = await decryptMessages(response.messages || [], row.id, creds, signal)
          if (signal.aborted) return
          index.upsertMessages(row.id, messages)
          index.markChatIndexed(row.id, row.last_activity)
        } catch (err) {
          if (signal.aborted) return
          console.warn('Search backfill skipped a chat:', row.id, err)
        }
        options.onProgress?.(seen)
        await sleep(delayMs, signal)
      } else {
        options.onProgress?.(seen)
      }
    }
    if (rows.length < pageSize) break
    skip += rows.length
  }
}

function indexGraph(
  index: LocalSearchIndex,
  seen: WeakSet<Message>,
  s: { chatId: string | null; nodes: ReturnType<typeof useMessageGraphStore.getState>['nodes'] } = useMessageGraphStore.getState(),
) {
  const chatId = s.chatId
  if (!chatId || isIncognitoChatId(chatId)) return
  const batch: Message[] = []
  for (const node of s.nodes.values()) {
    if (node.status !== 'stored' || node.contentLoaded === false) continue
    if (seen.has(node.message)) continue
    seen.add(node.message)
    batch.push(node.message)
  }
  if (batch.length > 0) index.upsertMessages(chatId, batch)
}

/** Start indexing for this user (load the stored index, subscribe, backfill). */
export async function startLocalSearch(
  creds: EncryptionCredentials,
  options: { backfill?: boolean; backfillDelayMs?: number; startDelayMs?: number; syncDelayMs?: number } = {},
): Promise<LocalSearchIndex | null> {
  if (active?.creds.userId === creds.userId) return active.index
  stopLocalSearch()
  const index = new LocalSearchIndex(creds.userId)
  const session: ActiveSearch = { index, creds, cleanups: [], backfill: new AbortController() }
  active = session
  useSearchStatusStore.getState().reset()
  try {
    await index.load()
  } catch (err) {
    console.warn('Search index unavailable:', err)
  }
  if (active !== session) return null

  // Messages: a debounced pass over the graph after any change.
  const seen = new WeakSet<Message>()
  let syncTimer: ReturnType<typeof setTimeout> | null = null
  const syncDelay = options.syncDelayMs ?? 500
  const scheduleSync = () => {
    if (syncTimer) return
    syncTimer = setTimeout(() => {
      syncTimer = null
      if (active === session) {
        indexGraph(index, seen)
        publish(index)
      }
    }, syncDelay)
  }
  session.cleanups.push(useMessageGraphStore.subscribe((state, prev) => {
    // Leaving a chat: index what it had now, before the graph is replaced
    // (a reply that landed just before the switch would be missed otherwise).
    if (state.chatId !== prev.chatId && prev.chatId && active === session) {
      indexGraph(index, seen, prev)
      publish(index)
    }
    if (state.nodes !== prev.nodes || state.chatId !== prev.chatId) scheduleSync()
  }))
  session.cleanups.push(() => {
    if (syncTimer) clearTimeout(syncTimer)
  })

  // Titles: whatever the chat list decrypted.
  const syncTitles = () => {
    for (const chat of useChatListStore.getState().chats) index.upsertTitle(chat.id, chat.title)
    publish(index)
  }
  session.cleanups.push(useChatListStore.subscribe((state, prev) => {
    if (state.chats !== prev.chats) syncTitles()
  }))

  session.cleanups.push(onMessagesDeleted((_chatId, ids) => {
    index.removeMessages(ids)
    publish(index)
  }))
  session.cleanups.push(onChatDeleted((chatId) => {
    index.removeChat(chatId)
    publish(index)
  }))

  if (typeof document !== 'undefined') {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void index.save()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onHide)
    session.cleanups.push(() => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onHide)
    })
  }

  syncTitles()
  indexGraph(index, seen)
  publish(index, { ready: true })

  if (options.backfill !== false) {
    const signal = session.backfill.signal
    void (async () => {
      await sleep(options.startDelayMs ?? 1500, signal)
      if (signal.aborted) return
      publish(index, { backfilling: true })
      try {
        await runSearchBackfill({
          index, creds, signal, delayMs: options.backfillDelayMs,
          onProgress: (count) => publish(index, { seenChats: count }),
        })
      } catch (err) {
        if (!signal.aborted) console.warn('Search backfill stopped:', err)
      } finally {
        publish(index, { backfilling: false })
        if (!signal.aborted) void index.save()
      }
    })()
  }
  return index
}

/** Stop indexing (unmount, lock): saves what's there unless `discard`. */
export function stopLocalSearch(options: { discard?: boolean } = {}): void {
  const session = active
  if (!session) return
  active = null
  session.backfill.abort()
  for (const cleanup of session.cleanups) cleanup()
  if (!options.discard) void session.index.save().finally(() => session.index.dispose())
  else session.index.dispose()
  useSearchStatusStore.getState().reset()
}

/** Sign-out / PIN reset: drop the in-memory index and every stored one. */
export async function clearLocalSearchData(): Promise<void> {
  stopLocalSearch({ discard: true })
  await idbDeletePrefix(INDEX_KEY_PREFIX)
}

if (typeof window !== 'undefined') auth.onAuthCleared(() => void clearLocalSearchData())
