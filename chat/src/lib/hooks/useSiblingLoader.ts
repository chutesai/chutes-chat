import { useEffect, useMemo, useRef } from 'react'
import { useMessageGraphStore } from '@/lib/stores/messageGraphStore'
import { getSiblingIds } from '@/lib/utils/messageGraph'
import * as messageOps from '@/lib/stores/messageOperations'
import type { Message } from '@/lib/types'

// ---------------------------------------------------------------------------
// Module-level micro-batch queue.
//
// Rows with siblings enqueue their loads here instead of fetching one by one;
// the queue flushes once per short debounce window through loadSiblingsBatch
// (one round trip + one parallel decrypt pass, the same path FlowView's
// useBatchSiblingLoader uses), and all waiters resolve from that batch result.
// ---------------------------------------------------------------------------

const BATCH_WINDOW_MS = 50

type SiblingLoadWaiter = { resolve: () => void; reject: (err: unknown) => void }
type PendingSiblingLoad = { chatId: string | null; waiters: SiblingLoadWaiter[] }

const pendingSiblingLoads = new Map<string, PendingSiblingLoad>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

function flushSiblingLoadQueue(): void {
  flushTimer = null
  const currentChatId = useMessageGraphStore.getState().chatId
  const ids: string[] = []
  const waiters: SiblingLoadWaiter[] = []
  for (const [id, pending] of pendingSiblingLoads) {
    if (pending.chatId === currentChatId) {
      ids.push(id)
      waiters.push(...pending.waiters)
    } else {
      // Chat switched inside the debounce window: drop silently — mirrors
      // loadSiblingsBatch's own stale-chat bail. The hook's loaded cache for
      // the old chat is cleared on chat change, so nothing stays marked.
      for (const w of pending.waiters) w.resolve()
    }
  }
  pendingSiblingLoads.clear()
  if (ids.length === 0) return
  messageOps.loadSiblingsBatch(ids).then(
    () => { for (const w of waiters) w.resolve() },
    (err: unknown) => { for (const w of waiters) w.reject(err) },
  )
}

function enqueueSiblingLoad(messageId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const existing = pendingSiblingLoads.get(messageId)
    if (existing) {
      existing.waiters.push({ resolve, reject })
    } else {
      pendingSiblingLoads.set(messageId, {
        chatId: useMessageGraphStore.getState().chatId,
        waiters: [{ resolve, reject }],
      })
    }
    if (flushTimer === null) flushTimer = setTimeout(flushSiblingLoadQueue, BATCH_WINDOW_MS)
  })
}

/**
 * Loads sibling data from the server for a message that has siblings
 * but where the graph only knows about one of them (the active branch).
 * Loads are coalesced through the module-level batch queue above.
 *
 * Used by the branch navigator in the list view.
 */
export function useSiblingLoader(messageId: string, hasSiblings?: boolean) {
  const loadedRef = useRef<Set<string>>(new Set())
  // '' is a supported sentinel for rows without siblings — the
  // selectors collapse to constants so those rows never re-render on chat or
  // structural changes (mirrors useNodeSiblings('')).
  const chatId = useMessageGraphStore((s) => (messageId ? s.chatId : null))
  const structuralVersion = useMessageGraphStore((s) => (messageId ? s.structuralVersion : 0))

  useEffect(() => {
    loadedRef.current.clear()
  }, [chatId])

  useEffect(() => {
    if (!messageId) return
    let cancelled = false
    const nodes = useMessageGraphStore.getState().nodes
    if (loadedRef.current.has(messageId)) {
      const loadedSiblingIds = getSiblingIds(nodes, messageId)
      if (loadedSiblingIds.length > 1) return
      loadedRef.current.delete(messageId)
    }
    const siblingIds = getSiblingIds(nodes, messageId)
    if (siblingIds.length > 1) {
      loadedRef.current.add(messageId)
      return
    }

    const node = nodes.get(messageId)
    const shouldLoad = hasSiblings ?? !!(node?.message.has_siblings || node?.message.is_fork)
    if (!shouldLoad) return

    loadedRef.current.add(messageId)
    enqueueSiblingLoad(messageId).catch(() => {
      if (!cancelled) loadedRef.current.delete(messageId)
    })
    return () => { cancelled = true }
  }, [messageId, hasSiblings, structuralVersion])
}

/**
 * Loads sibling data for all messages in a list that have siblings.
 * Used by FlowView which needs to load siblings for all visible messages.
 * Loads them in one batch, so a large chat gets one decrypt/merge pass
 * rather than one per message.
 */
export function useBatchSiblingLoader(messages: Message[], chatId?: string) {
  const loadedRef = useRef<Set<string>>(new Set())
  const structuralVersion = useMessageGraphStore((s) => s.structuralVersion)

  const messageKey = useMemo(() =>
    messages.map(m => `${m.id}:${m.has_siblings}:${m.is_fork}`).join(','),
    [messages]
  )

  useEffect(() => {
    loadedRef.current.clear()
  }, [chatId])

  useEffect(() => {
    const nodes = useMessageGraphStore.getState().nodes
    const toLoad: string[] = []

    for (const message of messages) {
      const siblingIds = getSiblingIds(nodes, message.id)
      if (loadedRef.current.has(message.id) && siblingIds.length <= 1) {
        loadedRef.current.delete(message.id)
      }
      if (!(message.has_siblings || message.is_fork) || loadedRef.current.has(message.id)) continue
      if (siblingIds.length > 1) {
        loadedRef.current.add(message.id)
        continue
      }
      toLoad.push(message.id)
    }

    if (toLoad.length === 0) return

    // One round trip for the whole list, then a concurrent decrypt.
    let cancelled = false
    for (const id of toLoad) loadedRef.current.add(id)
    void messageOps.loadSiblingsBatch(toLoad).catch(() => {
      if (cancelled) return
      for (const id of toLoad) loadedRef.current.delete(id)
    })

    return () => { cancelled = true }
  }, [messageKey, structuralVersion, chatId]) // eslint-disable-line react-hooks/exhaustive-deps
}
