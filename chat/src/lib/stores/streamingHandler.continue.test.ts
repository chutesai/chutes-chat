import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  sendMessage: vi.fn(),
  updateMessage: vi.fn(async () => ({ id: 'assistant-1', is_edited: true })),
}))

import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import type { Chat, Message } from '@/lib/types'
import { useChatListStore } from './chatListStore'
import { useMessageGraphStore } from './messageGraphStore'
import { cancelStreaming, executeContinueStream } from './streamingHandler'

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return {
    ...overrides,
  } as Message
}

function makeChat(overrides: Partial<Chat> & Pick<Chat, 'id'>): Chat {
  return { title: null, ...overrides } as Chat
}

const CREDS = { userId: 'user-1' }

describe('executeContinueStream regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useMessageGraphStore.getState().reset()
    useChatListStore.getState().reset()
  })

  it('prompt mode sends an ephemeral instruction, strips reasoning and separates the continuation', async () => {
    const chatId = 'chat-prompt-continue'
    const assistant = makeMessage({ id: 'assistant-1', chatId, content: 'First part.', sender: 'assistant', timestamp: '2026-03-10T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)
    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onChunk('<think>plan</think>Second part.')
      params.onDone('<think>plan</think>Second part.', undefined)
    })
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({ encryptedContent: 'ciphertext', iv: 'iv', salt: '', enc_version: 3 } as any)

    await executeContinueStream({
      chatId, existingMessageId: assistant.id, messageHistory: [{ id: assistant.id, role: 'assistant', content: assistant.content }],
      model: 'test-model', mode: 'prompt', maxTokens: 64, systemPrompt: 'Be terse.', creds: CREDS,
    })

    const call = vi.mocked(api.sendMessage as any).mock.calls[0][0]
    expect(call.continueFinalMessage).toBeUndefined()
    expect(call.systemPrompt).toBe('Be terse.')
    expect(call.messageHistory.at(-1)).toEqual({ role: 'user', content: 'Continue your last response.' })
    expect(api.updateMessage).toHaveBeenCalledWith(assistant.id, {
      encrypted_content: 'ciphertext', iv: 'iv', salt: '', enc_version: 3, assert_leaf: true,
    })
    expect(EncryptionService.encryptMessage).toHaveBeenCalledWith('First part. Second part.', 'user-1', Aad.message(chatId, assistant.id))
    expect(useMessageGraphStore.getState().nodes.get(assistant.id)?.message.content).toBe('First part. Second part.')
  })

  it('keeps provider-native API suffixes contiguous for mid-word continuation', async () => {
    const chatId = 'chat-native-mid-word'
    const assistant = makeMessage({
      id: 'assistant-1',
      chatId,
      content: 'unfin',
      sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z',
    })
    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)
    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onChunk('ished')
      params.onDone('ished', undefined)
    })
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({
      encryptedContent: 'ciphertext',
      iv: 'iv',
      salt: 'salt',
      enc_version: 3,
    } as any)

    await executeContinueStream({
      chatId,
      existingMessageId: assistant.id,
      messageHistory: [],
      model: 'test-model',
      mode: 'api',
      maxTokens: 32,
      creds: CREDS,
    })

    expect(useMessageGraphStore.getState().nodes.get(assistant.id)?.message.content)
      .toBe('unfinished')
  })

  it('persists keep-partial continue content when stopped', async () => {
    const chatId = 'chat-continue-keep'
    const assistant = makeMessage({
      id: 'assistant-1',
      chatId,
      content: 'Original',
      sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z',
    })
    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)

    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onChunk(' partial')
      await Promise.resolve()
      cancelStreaming(true)
      params.onError('aborted')
    })
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({
      encryptedContent: 'ciphertext',
      iv: 'iv',
      salt: '',
      enc_version: 3,
    } as any)

    const result = await executeContinueStream({
      chatId,
      existingMessageId: assistant.id,
      messageHistory: [],
      model: 'test-model',
      mode: 'api',
      temperature: 0.7,
      maxTokens: 128,
      samplingParams: {},
      creds: CREDS,
    } as any)

    expect(api.updateMessage).toHaveBeenCalledWith(assistant.id, {
      encrypted_content: 'ciphertext',
      iv: 'iv',
      salt: '',
      enc_version: 3,
      assert_leaf: true,
    })
    expect(result.content).toBe('Original partial')
    expect(result.aborted).toBe(true)
  })

  it('restores the node and skips persisting when the stream errors', async () => {
    // A non-abort SSE `error` frame after chunks is handled as executeStream
    // handles it: restore originalContent, skip persistence, and return
    // `streamError` so continueMessage can alert.
    const chatId = 'chat-continue-stream-error'
    const assistant = makeMessage({
      id: 'assistant-1',
      chatId,
      content: 'Original',
      sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z',
    })
    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)

    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onChunk(' partial')
      await Promise.resolve()
      // Server-side error frame, not an abort.
      params.onError('model exploded', 'upstream_error')
    })
    const encryptSpy = vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({
      encryptedContent: 'ciphertext',
      iv: 'iv',
      salt: '',
      enc_version: 3,
    } as any)

    const result = await executeContinueStream({
      chatId,
      existingMessageId: assistant.id,
      messageHistory: [],
      model: 'test-model',
      mode: 'api',
      temperature: 0.7,
      maxTokens: 128,
      samplingParams: {},
      creds: CREDS,
    } as any)

    // Nothing was encrypted or persisted.
    expect(encryptSpy).not.toHaveBeenCalled()
    expect(api.updateMessage).not.toHaveBeenCalled()
    // The error is surfaced so continueMessage can alert.
    expect(result.error).toBe(true)
    expect(result.streamError).toBe('model exploded')
    expect(result.aborted).toBe(false)
    expect(result.content).toBe('Original')
    // The node was restored to its pre-continue content and streaming cleared.
    const post = useMessageGraphStore.getState()
    expect(post.nodes.get(assistant.id)?.message.content).toBe('Original')
    expect(post.nodes.get(assistant.id)?.status).toBe('stored')
    expect(post.streaming.active).toBe(false)
  })

  it('does not save continued content if discard happens during final persistence', async () => {
    const chatId = 'chat-continue-discard'
    const assistant = makeMessage({
      id: 'assistant-1',
      chatId,
      content: 'Original',
      sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z',
    })
    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)

    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onChunk(' partial')
      params.onDone(' partial', undefined)
    })
    vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async () => {
      cancelStreaming(false)
      return {
        encryptedContent: 'ciphertext',
        iv: 'iv',
        salt: 'salt',
      } as any
    })

    const result = await executeContinueStream({
      chatId,
      existingMessageId: assistant.id,
      messageHistory: [],
      model: 'test-model',
      mode: 'api',
      temperature: 0.7,
      maxTokens: 128,
      samplingParams: {},
      creds: CREDS,
    } as any)

    expect(api.updateMessage).not.toHaveBeenCalled()
    expect(result.content).toBe('Original')
    expect(useMessageGraphStore.getState().nodes.get(assistant.id)?.message.content).toBe('Original')
  })

  it('preserves cached summary when continuing an unrelated message', async () => {
    const chatId = 'chat-continue-keep-summary'
    const assistant = makeMessage({
      id: 'assistant-1',
      chatId,
      content: 'Original',
      sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z',
    })
    const chat = makeChat({
      id: chatId,
      cached_summary_encrypted: 'cipher',
      cached_summary_iv: 'iv',
      cached_summary_salt: 'salt',
      cached_summary_message_ids: ['older-message'],
    })

    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)
    useMessageGraphStore.getState().setCurrentChat(chat)
    useMessageGraphStore.getState().setContext({
      cachedSummary: { text: 'Cached summary', message_ids: ['older-message'] },
    })
    useChatListStore.getState().setChats([chat])

    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onDone(' partial', undefined)
    })
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({
      encryptedContent: 'ciphertext',
      iv: 'iv',
      salt: '',
      enc_version: 3,
    } as any)

    await executeContinueStream({
      chatId,
      existingMessageId: assistant.id,
      messageHistory: [],
      model: 'test-model',
      mode: 'api',
      temperature: 0.7,
      maxTokens: 128,
      samplingParams: {},
      creds: CREDS,
    } as any)

    expect(useMessageGraphStore.getState().context.cachedSummary).toEqual({
      text: 'Cached summary',
      message_ids: ['older-message'],
    })
    expect(useMessageGraphStore.getState().currentChat?.cached_summary_message_ids).toEqual(['older-message'])
  })

  it('clears cached summary when continuing a summarized message', async () => {
    const chatId = 'chat-continue-clear-summary'
    const assistant = makeMessage({
      id: 'assistant-1',
      chatId,
      content: 'Original',
      sender: 'assistant',
      timestamp: '2026-03-10T00:00:00.000Z',
    })
    const chat = makeChat({
      id: chatId,
      cached_summary_encrypted: 'cipher',
      cached_summary_iv: 'iv',
      cached_summary_salt: 'salt',
      cached_summary_message_ids: [assistant.id],
    })

    useMessageGraphStore.getState().loadChat(chatId, [assistant], assistant.id)
    useMessageGraphStore.getState().setCurrentChat(chat)
    useMessageGraphStore.getState().setContext({
      cachedSummary: { text: 'Cached summary', message_ids: [assistant.id] },
    })
    useChatListStore.getState().setChats([chat])

    vi.mocked(api.sendMessage as any).mockImplementation(async (params: any) => {
      params.onDone(' partial', undefined)
    })
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue({
      encryptedContent: 'ciphertext',
      iv: 'iv',
      salt: '',
      enc_version: 3,
    } as any)

    await executeContinueStream({
      chatId,
      existingMessageId: assistant.id,
      messageHistory: [],
      model: 'test-model',
      mode: 'api',
      temperature: 0.7,
      maxTokens: 128,
      samplingParams: {},
      creds: CREDS,
    } as any)

    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
    expect(useMessageGraphStore.getState().currentChat?.cached_summary_message_ids).toBeUndefined()
    expect(useChatListStore.getState().findChat(chatId)?.cached_summary_message_ids).toBeUndefined()
  })
})
