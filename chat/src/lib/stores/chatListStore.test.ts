import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import type { Chat, Message } from '@/lib/types'
import type { MessageNode } from '@/lib/utils/messageGraph'
import {
  chatDisplayTitle,
  deriveFinalizedChatPreview,
  loadChatListPage,
  mapChatResponse,
  useChatListStore,
} from './chatListStore'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getChats: vi.fn(),
  batchGetLastMessages: vi.fn(),
}))

function message(id: string, content: string, overrides: Partial<Message> = {}): Message {
  return { id, chatId: 'chat-1', content, sender: 'assistant', timestamp: '2026-07-22T15:00:00+00:00', ...overrides }
}

function node(value: Message, parentId: string | null, status: MessageNode['status']): MessageNode {
  return { id: value.id, parentId, childIds: [], message: value, status }
}

function chat(lastMessage?: string): Chat {
  return { id: 'chat-1', title: 'Rust help', lastMessage }
}

describe('chat list preview lifecycle', () => {
  beforeEach(() => useChatListStore.getState().reset())

  it('ignores empty streaming leaves and reasoning, then refreshes at finalization', () => {
    const root = node(message('root', '<think>hmm</think>Previous reply'), null, 'stored')
    const streaming = node(message('stream', ''), root.id, 'streaming')
    root.childIds = [streaming.id]
    const nodes = new Map([[root.id, root], [streaming.id, streaming]])

    expect(deriveFinalizedChatPreview(nodes, streaming.id)).toBe('Previous reply')

    streaming.message = message(streaming.id, 'Fresh finalized reply')
    streaming.status = 'stored'
    expect(deriveFinalizedChatPreview(nodes, streaming.id)).toBe('Fresh finalized reply')
  })

  it('never replaces a fetched preview with empty mapped chat data or placeholders', () => {
    useChatListStore.getState().setChats([chat('Fetched preview')])

    useChatListStore.getState().updateChat('chat-1', { lastMessage: '' })
    expect(useChatListStore.getState().findChat('chat-1')?.lastMessage).toBe('Fetched preview')

    useChatListStore.getState().setChats([chat()])
    expect(useChatListStore.getState().findChat('chat-1')?.lastMessage).toBe('Fetched preview')

    useChatListStore.getState().updateChat('chat-1', { lastMessage: 'No messages yet' })
    expect(useChatListStore.getState().findChat('chat-1')?.lastMessage).toBe('Fetched preview')
  })

  it('accepts only non-empty finalized preview updates', () => {
    useChatListStore.getState().setChats([chat('Existing')])
    useChatListStore.getState().updateFinalizedPreview('chat-1', '   ')
    expect(useChatListStore.getState().findChat('chat-1')?.lastMessage).toBe('Existing')

    useChatListStore.getState().updateFinalizedPreview('chat-1', 'New reply')
    expect(useChatListStore.getState().findChat('chat-1')?.lastMessage).toBe('New reply')

    useChatListStore.getState().clearPreview('chat-1')
    expect(useChatListStore.getState().findChat('chat-1')?.lastMessage).toBe('No messages yet')
  })

  it('moves a touched chat to the top', () => {
    useChatListStore.getState().setChats([{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }])
    useChatListStore.getState().touchChat('b')
    expect(useChatListStore.getState().chats.map((c) => c.id)).toEqual(['b', 'a'])
  })

  it('labels untitled chats', () => {
    expect(chatDisplayTitle({ title: null })).toBe('Untitled chat')
    expect(chatDisplayTitle({ title: '  ' })).toBe('Untitled chat')
    expect(chatDisplayTitle({ title: 'Plan' })).toBe('Plan')
  })
})

describe('loadChatListPage', () => {
  beforeEach(() => {
    useChatListStore.getState().reset()
    vi.spyOn(EncryptionService, 'decryptMessage').mockImplementation(async (payload) => `plain:${payload.encryptedContent}`)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('decrypts titles and last-message previews in the browser', async () => {
    vi.mocked(api.getChats).mockResolvedValue([
      { id: 'c1', title_encrypted: 'T1', title_iv: 'iv', title_enc_version: 3 },
      { id: 'c2' },
    ])
    vi.mocked(api.batchGetLastMessages).mockResolvedValue({
      messages: {
        c1: { id: 'm', sender: 'assistant', encrypted_content: 'M1', iv: 'iv', salt: '', enc_version: 3, timestamp: 't' },
        c2: null,
      },
    })

    await loadChatListPage({ userId: 'u1' })

    const chats = useChatListStore.getState().chats
    expect(chats.map((c) => [c.id, c.title, c.lastMessage])).toEqual([
      ['c1', 'plain:T1', 'plain:M1'],
      ['c2', null, 'No messages yet'],
    ])
    expect(EncryptionService.decryptMessage).toHaveBeenCalledWith({ encryptedContent: 'T1', iv: 'iv', enc_version: 3 }, 'u1', Aad.title('c1'))
    // The preview is bound to its chat and message id.
    expect(EncryptionService.decryptMessage).toHaveBeenCalledWith({ encryptedContent: 'M1', iv: 'iv', enc_version: 3 }, 'u1', Aad.message('c1', 'm'))
    expect(useChatListStore.getState().hasMore).toBe(false)
    expect(useChatListStore.getState().isLoading).toBe(false)
  })

  it('records the error when the list fails to load', async () => {
    vi.mocked(api.getChats).mockRejectedValue(new Error('offline'))
    await loadChatListPage({ userId: 'u1' })
    expect(useChatListStore.getState().error).toBe('offline')
  })

  it('maps a detail row with its summary and system prompt ciphertext', () => {
    const mapped = mapChatResponse({
      id: 'c', cached_summary_encrypted: 's', cached_summary_message_ids: ['m'], cached_summary_enc_version: 3,
      system_prompt_encrypted: 'p', system_prompt_iv: 'iv', system_prompt_enc_version: 3,
    }, 'Title')
    expect(mapped).toMatchObject({
      id: 'c', title: 'Title', cached_summary_encrypted: 's', cached_summary_message_ids: ['m'],
      system_prompt_encrypted: 'p', system_prompt_enc_version: 3,
    })
  })
})
