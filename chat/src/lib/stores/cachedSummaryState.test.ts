/**
 * Summary invalidation on edit/delete: the backend drops its copy, and the
 * client's decrypted copy must follow — edits keep message ids, so the
 * trimming service's prefix-match would reuse a summary of content that no
 * longer exists.
 */
import { beforeEach, describe, expect, it } from 'vitest'

import type { Chat } from '@/lib/types'
import { useChatListStore } from './chatListStore'
import { useMessageGraphStore } from './messageGraphStore'
import {
  cachedSummaryMessageIdsOutside,
  cachedSummaryWipeGuard,
  clearAllCachedSummaries,
  clearCachedSummaryIfAffected,
  clearDeletedCachedSummary,
  collectDescendantMessageIds,
} from './cachedSummaryState'

const CHAT_ID = 'summary-chat'

describe('clearCachedSummaryIfAffected', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
    useChatListStore.getState().reset()
    useMessageGraphStore.getState().loadChat(CHAT_ID, [])
  })

  it('clears the summary, the open chat fields and the list row when a covered message changes', () => {
    const chat = { id: CHAT_ID, title: null, cached_summary_encrypted: 'c', cached_summary_message_ids: ['m1'] } as Chat
    useMessageGraphStore.getState().setCurrentChat(chat)
    useChatListStore.getState().setChats([chat])
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 'shared', message_ids: ['m1'] } })

    clearCachedSummaryIfAffected(CHAT_ID, ['m1'])

    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
    expect(useMessageGraphStore.getState().currentChat?.cached_summary_encrypted).toBeUndefined()
    expect(useChatListStore.getState().findChat(CHAT_ID)?.cached_summary_message_ids).toBeUndefined()
  })

  it('leaves everything untouched when no tracked id is affected', () => {
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 'shared', message_ids: ['m1'] } })
    clearCachedSummaryIfAffected(CHAT_ID, ['unrelated', null, undefined, ''])
    expect(useMessageGraphStore.getState().context.cachedSummary).toEqual({ text: 'shared', message_ids: ['m1'] })
  })

  it('ignores another chat', () => {
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 'shared', message_ids: ['m1'] } })
    clearCachedSummaryIfAffected('other-chat', ['m1'])
    expect(useMessageGraphStore.getState().context.cachedSummary).toBeDefined()
  })

  it('lists covered ids a delete would lose', () => {
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 's', message_ids: ['m1', 'm2', 'm3'] } })
    expect(cachedSummaryMessageIdsOutside(new Set(['m2']))).toEqual(['m1', 'm3'])
  })
})

describe('cachedSummaryWipeGuard', () => {
  it("turns false once the chat's summaries are wiped, and only that chat's", () => {
    const pendingHere = cachedSummaryWipeGuard(CHAT_ID)
    const pendingElsewhere = cachedSummaryWipeGuard('other-chat')

    clearAllCachedSummaries(CHAT_ID)

    expect(pendingHere()).toBe(false)
    expect(pendingElsewhere()).toBe(true)
    // A load that starts after the wipe reads what the server has now.
    expect(cachedSummaryWipeGuard(CHAT_ID)()).toBe(true)
  })
})

describe('collectDescendantMessageIds', () => {
  it('collects a node and everything below it', () => {
    useMessageGraphStore.getState().loadChat(CHAT_ID, [
      { id: 'a', chatId: CHAT_ID, content: 'a', sender: 'user', timestamp: '2026-01-01T00:00:00Z' },
      { id: 'b', chatId: CHAT_ID, content: 'b', sender: 'assistant', timestamp: '2026-01-01T00:00:01Z', parent_message_id: 'a' },
      { id: 'c', chatId: CHAT_ID, content: 'c', sender: 'user', timestamp: '2026-01-01T00:00:02Z', parent_message_id: 'b' },
    ])
    expect(collectDescendantMessageIds(useMessageGraphStore.getState().nodes, 'b').sort()).toEqual(['b', 'c'])
  })
})

describe('clearDeletedCachedSummary', () => {
  beforeEach(() => {
    useMessageGraphStore.getState().reset()
    useChatListStore.getState().reset()
    useMessageGraphStore.getState().loadChat(CHAT_ID, [])
  })

  it('drops the summary and marks the last-send stats summary-free, like the server', () => {
    const stats = {
      strategy: 'summarize', summary_used: true, summary_in_context: true, summary_model: 'm',
      generated_summary: { text: 'secret summary', message_ids: ['m1'] }, final_tokens: 10,
    }
    const chat = { id: CHAT_ID, title: null, cached_summary_encrypted: 'c', cached_summary_message_ids: ['m1'], last_context_stats: stats } as Chat
    useMessageGraphStore.getState().setCurrentChat(chat)
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 'secret summary', message_ids: ['m1'] }, contextStats: stats })

    clearDeletedCachedSummary(CHAT_ID)

    const s = useMessageGraphStore.getState()
    expect(s.context.cachedSummary).toBeUndefined()
    expect(s.context.contextStats).toMatchObject({ summary_used: false, summary_in_context: false, generated_summary: null, summary_model: null, final_tokens: 10 })
    expect(s.currentChat?.last_context_stats).toMatchObject({ summary_used: false, generated_summary: null })
    expect(s.currentChat?.cached_summary_encrypted).toBeUndefined()
  })
})
