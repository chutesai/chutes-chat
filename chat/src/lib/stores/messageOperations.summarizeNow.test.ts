import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  summarizeChatNow: vi.fn(),
  updateChatCachedSummary: vi.fn(async () => ({})),
  deleteChatCachedSummary: vi.fn(async () => ({})),
}))

import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import type { Chat, Message } from '@/lib/types'
import { clearAllCachedSummaries } from './cachedSummaryState'
import { useChatListStore } from './chatListStore'
import { useMessageGraphStore } from './messageGraphStore'
import { initMessageOperations, summarizeNow } from './messageOperations'

const CHAT_ID = 'chat-summarize-now'

function msg(id: string, sender: 'user' | 'assistant', second: number, parent?: string, extra?: Partial<Message>): Message {
  return {
    id,
    chatId: CHAT_ID,
    content: `${id} text`,
    sender,
    timestamp: `2026-03-10T00:00:0${second}.000Z`,
    parent_message_id: parent,
    ...extra,
  } as Message
}

const SUMMARY = { text: 'fresh summary', message_ids: ['u1', 'a1'] }

function setup() {
  const onReplyStored = vi.fn()
  initMessageOperations({
    getCredentials: () => ({ userId: 'user-1' }),
    getStripReasoningFromHistory: () => true,
    showAlert: vi.fn(),
    onReplyStored,
  } as unknown as Parameters<typeof initMessageOperations>[0])
  const messages = [
    msg('u1', 'user', 0),
    msg('a1', 'assistant', 1, 'u1', { content: '<think>plan</think>reply one' }),
    msg('u2', 'user', 3, 'a1'),
    msg('a2', 'assistant', 4, 'u2'),
  ]
  const store = useMessageGraphStore.getState()
  const chat: Chat = { id: CHAT_ID, title: 'T' }
  store.setCurrentChat(chat)
  useChatListStore.getState().setChats([chat])
  store.loadChat(CHAT_ID, messages, 'a2')
  store.setContext({
    cachedSummary: { text: 'old summary', message_ids: ['u1'] },
    contextStats: { summary_used: true, generated_summary: { text: 'old summary', message_ids: ['u1'] }, summary_model: 'm' },
  })
  return { onReplyStored }
}

describe('summarizeNow', () => {
  beforeEach(() => {
    vi.mocked(api.summarizeChatNow).mockReset()
    vi.mocked(api.updateChatCachedSummary).mockReset().mockResolvedValue({})
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({ encryptedContent: 'summary-ct', iv: 'iv', salt: '', enc_version: 3 })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sends the active path with the cached summary, then encrypts, saves and applies the result', async () => {
    const { onReplyStored } = setup()
    vi.mocked(api.summarizeChatNow).mockResolvedValue({
      generated_summary: SUMMARY, summarized_count: 1, unsummarized_count: 0, summary_model: 'm',
    })

    const result = await summarizeNow()

    expect(result).toEqual({ ok: true, summarizedCount: 1, unsummarizedCount: 0 })
    const request = vi.mocked(api.summarizeChatNow).mock.calls[0][0]
    expect(request.chatId).toBe(CHAT_ID)
    // Reasoning is stripped, like a send's history.
    expect(request.messageHistory).toEqual([
      { id: 'u1', role: 'user', content: 'u1 text' },
      { id: 'a1', role: 'assistant', content: 'reply one' },
      { id: 'u2', role: 'user', content: 'u2 text' },
      { id: 'a2', role: 'assistant', content: 'a2 text' },
    ])
    expect(request.cachedSummary).toEqual({ text: 'old summary', message_ids: ['u1'] })
    // The plaintext came back once; it goes back only as ciphertext.
    expect(EncryptionService.encryptMessage).toHaveBeenCalledWith('fresh summary', 'user-1', Aad.summary(CHAT_ID))
    expect(api.updateChatCachedSummary).toHaveBeenCalledWith(CHAT_ID, {
      encrypted_content: 'summary-ct',
      iv: 'iv',
      salt: '',
      message_ids: SUMMARY.message_ids,
      enc_version: 3,
      invalidate_snapshot: true,
    })
    const context = useMessageGraphStore.getState().context
    expect(context.cachedSummary).toEqual(SUMMARY)
    expect(context.contextStats?.generated_summary).toBeNull()
    expect(context.contextStats?.summary_used).toBe(true)
    expect(useMessageGraphStore.getState().currentChat?.cached_summary_encrypted).toBe('summary-ct')
    expect(useChatListStore.getState().findChat(CHAT_ID)?.cached_summary_message_ids).toEqual(SUMMARY.message_ids)
    // Billed: the balance refreshes afterwards.
    expect(onReplyStored).toHaveBeenCalledWith(CHAT_ID)
  })

  it('reports a server error and leaves the cached summary alone', async () => {
    setup()
    vi.mocked(api.summarizeChatNow).mockRejectedValue(new Error('Everything before your latest message is already summarized.'))

    const result = await summarizeNow()

    expect(result).toEqual({ ok: false, error: 'Everything before your latest message is already summarized.' })
    expect(api.updateChatCachedSummary).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().context.cachedSummary?.text).toBe('old summary')
  })

  it('does not apply a summary that failed to save', async () => {
    setup()
    vi.mocked(api.updateChatCachedSummary).mockRejectedValue(new Error('500'))
    vi.mocked(api.summarizeChatNow).mockResolvedValue({
      generated_summary: SUMMARY, summarized_count: 1, unsummarized_count: 0, summary_model: 'm',
    })

    const result = await summarizeNow()

    expect(result).toEqual({ ok: false, error: 'Failed to save the summary.' })
    expect(useMessageGraphStore.getState().context.cachedSummary?.text).toBe('old summary')
  })

  it('drops the result when a settings change wiped the summaries meanwhile', async () => {
    setup()
    vi.mocked(api.summarizeChatNow).mockImplementation(async () => {
      clearAllCachedSummaries(CHAT_ID)
      return { generated_summary: SUMMARY, summarized_count: 1, unsummarized_count: 0, summary_model: 'm' }
    })

    const result = await summarizeNow()

    expect(result.ok).toBe(false)
    expect(api.updateChatCachedSummary).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
  })

  it('refuses while a reply is streaming', async () => {
    setup()
    const store = useMessageGraphStore.getState()
    store.setStreaming({ ...store.streaming, active: true })

    const result = await summarizeNow()

    expect(result.ok).toBe(false)
    expect(api.summarizeChatNow).not.toHaveBeenCalled()
  })
})
