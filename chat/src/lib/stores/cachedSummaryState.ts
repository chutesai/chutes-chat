import type { ChatContextStats } from '@/lib/types'
import { useChatListStore } from './chatListStore'
import { useMessageGraphStore, type MessageNode } from './messageGraphStore'

/**
 * Client-side bookkeeping for the chat's cached summary. The decrypted
 * summary in `context.cachedSummary` is sent with every message, so it must
 * be dropped whenever the server drops its copy.
 */

type MessageIdLike = string | null | undefined

const CLEARED_CACHED_SUMMARY_FIELDS = {
  cached_summary_encrypted: undefined,
  cached_summary_iv: undefined,
  cached_summary_salt: undefined,
  cached_summary_message_ids: undefined,
  cached_summary_enc_version: undefined,
} as const

function getTrackedCachedSummaryMessageIds(): string[] {
  const state = useMessageGraphStore.getState()
  const ids = state.context.cachedSummary?.message_ids ?? state.currentChat?.cached_summary_message_ids
  if (!Array.isArray(ids)) return []
  return ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
}

/** Message ids the cached summary covers that aren't in `keptIds`. */
export function cachedSummaryMessageIdsOutside(keptIds: ReadonlySet<string>): string[] {
  return getTrackedCachedSummaryMessageIds().filter((id) => !keptIds.has(id))
}

export function cachedSummaryTouchesMessageIds(messageIds: Iterable<MessageIdLike>): boolean {
  const trackedIds = getTrackedCachedSummaryMessageIds()
  if (!trackedIds.length) return false
  const affected = new Set<string>()
  for (const id of messageIds) {
    if (typeof id === 'string' && id.length > 0) affected.add(id)
  }
  if (!affected.size) return false
  return trackedIds.some((id) => affected.has(id))
}

/** Drop the chat's cached summary from client state after the server wiped its copy. */
export function clearCachedSummary(chatId: string): void {
  const state = useMessageGraphStore.getState()
  if (state.chatId === chatId) state.setContext({ cachedSummary: undefined })
  if (state.currentChat?.id === chatId) state.updateCurrentChat(CLEARED_CACHED_SUMMARY_FIELDS)
  useChatListStore.getState().updateChat(chatId, CLEARED_CACHED_SUMMARY_FIELDS)
}

/**
 * The user deleted the cached summary (`DELETE /chats/{id}/cached-summary`):
 * besides the summary itself, the server marks its last-send stats as
 * summary-free. Mirror both, or the context details keep showing the
 * deleted summary from the last stream's stats until the next send.
 */
export function clearDeletedCachedSummary(chatId: string): void {
  clearCachedSummary(chatId)
  const strip = <T extends ChatContextStats>(stats: T): T => ({
    ...stats,
    summary_used: false,
    summary_in_context: false,
    generated_summary: null,
    summary_model: null,
  })
  const state = useMessageGraphStore.getState()
  if (state.chatId === chatId && state.context.contextStats) {
    state.setContext({ contextStats: strip(state.context.contextStats) })
  }
  if (state.currentChat?.id === chatId && state.currentChat.last_context_stats) {
    state.updateCurrentChat({ last_context_stats: strip(state.currentChat.last_context_stats) })
  }
}

// Per chat, how many times the server has wiped its summaries.
const summaryWipeCounts = new Map<string, number>()

/**
 * For a summary load or save starting now: a check that stays true until
 * the server wipes the chat's summary (a settings change). A load already
 * pending then would otherwise write the wiped summary back.
 */
export function cachedSummaryWipeGuard(chatId: string): () => boolean {
  const wipesAtStart = summaryWipeCounts.get(chatId) ?? 0
  return () => (summaryWipeCounts.get(chatId) ?? 0) === wipesAtStart
}

/**
 * A summary-settings change made the server delete the summary
 * (`cached_summary_cleared`): drop it and discard pending loads.
 */
export function clearAllCachedSummaries(chatId: string): void {
  summaryWipeCounts.set(chatId, (summaryWipeCounts.get(chatId) ?? 0) + 1)
  clearCachedSummary(chatId)
}

/** Drop the summary when an edit/delete/branch switch touched a message it covers. */
export function clearCachedSummaryIfAffected(chatId: string, messageIds: Iterable<MessageIdLike>): void {
  const state = useMessageGraphStore.getState()
  if (state.chatId !== chatId) return
  if (cachedSummaryTouchesMessageIds(messageIds)) clearCachedSummary(chatId)
}

export function collectDescendantMessageIds(nodes: Map<string, MessageNode>, rootMessageId: string): string[] {
  const collected: string[] = []
  const seen = new Set<string>()
  const stack = [rootMessageId]
  while (stack.length > 0) {
    const currentId = stack.pop()
    if (!currentId || seen.has(currentId)) continue
    seen.add(currentId)
    collected.push(currentId)
    const node = nodes.get(currentId)
    if (!node) continue
    for (const childId of node.childIds) stack.push(childId)
  }
  return collected
}
