import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    formatSseError: actual.formatSseError,
    isChutesBillingKind: actual.isChutesBillingKind,
    storeMessage: vi.fn(),
    sendMessage: vi.fn(),
    deleteMessage: vi.fn(async () => ({ message: 'deleted', new_active_message_id: null })),
    activateReroll: vi.fn(async (id: string) => ({ status: 'ok', activated_id: id, active_message_id: id })),
    forkChat: vi.fn(),
    duplicateChat: vi.fn(),
    deleteMessagesBatch: vi.fn(),
    updateChatCachedSummary: vi.fn(async () => ({})),
  }
})

// Fork and duplicate rebind their copies in the browser (lib/chat-copy.ts has its own tests).
vi.mock('@/lib/chat-copy', () => ({ copyChat: vi.fn() }))

import * as api from '@/lib/api'
import { copyChat } from '@/lib/chat-copy'
import { Aad, EncryptionService } from '@/lib/encryption'
import type { Message } from '@/lib/types'
import { useChatListStore } from './chatListStore'
import { useMessageGraphStore } from './messageGraphStore'
import {
  composeSendMessage,
  discardMultiModelResults,
  duplicateChat,
  forkAtMessage,
  initMessageOperations,
  resetMessageOperationsState,
  resolveSystemPrompt,
  selectMultiModelBranch,
} from './messageOperations'
import { useUserSettingsStore } from './userSettingsStore'

const CHAT_ID = 'chat-send'

function msg(id: string, sender: 'user' | 'assistant', second: number, parent?: string, extra?: Partial<Message>): Message {
  return {
    id, chatId: CHAT_ID, content: `${id} text`, sender,
    timestamp: `2026-03-10T00:00:0${second}.000Z`, parent_message_id: parent, ...extra,
  } as Message
}

type Deps = Parameters<typeof initMessageOperations>[0]

function setup(overrides: Partial<Deps> = {}) {
  const deps: Deps = {
    getCredentials: () => ({ userId: 'user-1' }),
    getModel: () => 'model-a',
    getModelParams: () => ({ temperature: 0.5, max_tokens: 2048, top_p: 0.9 }),
    getAdjustedParams: () => new Set(['temperature', 'max_tokens']),
    getReasoningEnabled: () => false,
    getStripReasoningFromHistory: () => true,
    showAlert: vi.fn(),
    showConfirm: vi.fn(async () => true),
    showChoice: vi.fn(async () => null),
    getAvailableModels: () => [{ id: 'model-a', supports_reasoning: true }, { id: 'model-b', supports_reasoning: false }],
    getMultiModelEnabled: () => false,
    getMultiModelConfig: () => [],
    getPrimaryModelRequests: () => 1,
    onBillingError: vi.fn(),
    onReplyStored: vi.fn(),
    ...overrides,
  }
  initMessageOperations(deps)
  const store = useMessageGraphStore.getState()
  store.setCurrentChat({ id: CHAT_ID, title: 'Chat', system_prompt: null })
  useChatListStore.getState().setChats([{ id: CHAT_ID, title: 'Chat' }])
  store.loadChat(CHAT_ID, [msg('u1', 'user', 0), msg('a1', 'assistant', 1, 'u1', { content: '<think>x</think>first reply' })], 'a1')
  return deps
}

function storeEchoesClientId() {
  vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({
    id: payload.client_id!, status: 'stored', has_siblings: false, is_fork: false,
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetMessageOperationsState()
  useMessageGraphStore.getState().reset()
  useChatListStore.getState().reset()
  useUserSettingsStore.getState().reset()
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({
    encryptedContent: `ct:${content}`, iv: 'iv', salt: '', enc_version: 3,
  }))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('composeSendMessage', () => {
  it('stores the encrypted user message before /send, then stores the reply under it', async () => {
    const deps = setup()
    const order: string[] = []
    vi.mocked(api.storeMessage).mockImplementation(async (payload) => {
      order.push(`store:${payload.sender}`)
      return { id: payload.client_id!, status: 'stored', has_siblings: false, is_fork: false }
    })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      order.push('send')
      params.onChunk('Second ')
      params.onChunk('reply')
      params.onDone('Second reply', { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })

    const result = await composeSendMessage({ content: 'Next question' })

    expect(result).toEqual({ sent: true })
    expect(order).toEqual(['store:user', 'send', 'store:assistant'])

    const userStore = vi.mocked(api.storeMessage).mock.calls[0][0]
    expect(userStore).toMatchObject({
      chatId: CHAT_ID, sender: 'user', parent_message_id: 'a1',
      encryptedContent: 'ct:Next question', salt: '', enc_version: 3,
    })
    expect(userStore.client_id).toBeTruthy()

    const send = vi.mocked(api.sendMessage).mock.calls[0][0]
    expect(send).toMatchObject({ chatId: CHAT_ID, message: 'Next question', model: 'model-a', temperature: 0.5, maxTokens: 2048, enableThinking: false })
    // Only adjusted params are sent; reasoning is stripped from history.
    expect(send.samplingParams?.top_p).toBeUndefined()
    expect(send.messageHistory).toEqual([
      { id: 'u1', role: 'user', content: 'u1 text' },
      { id: 'a1', role: 'assistant', content: 'first reply' },
      { id: userStore.client_id, role: 'user', content: 'Next question' },
    ])

    const assistantStore = vi.mocked(api.storeMessage).mock.calls[1][0]
    expect(assistantStore).toMatchObject({ sender: 'assistant', parent_message_id: userStore.client_id, model: 'model-a', enc_version: 3 })
    const s = useMessageGraphStore.getState()
    expect(s.nodes.get(s.activeLeafId!)?.message.content).toBe('Second reply')
    expect(s.streaming.active).toBe(false)
    expect(deps.onReplyStored).toHaveBeenCalledWith(CHAT_ID)
  })

  it('does not call /send when the user message fails to save', async () => {
    const deps = setup()
    vi.mocked(api.storeMessage).mockRejectedValue(new Error('500'))

    const result = await composeSendMessage({ content: 'Lost' })

    expect(result).toEqual({ sent: false })
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(deps.showAlert).toHaveBeenCalledWith('Failed to save your message. Please try again.', { type: 'error' })
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
  })

  it('reports a Chutes billing refusal once, as the billing banner (no toast)', async () => {
    const deps = setup()
    storeEchoesClientId()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onError("This app can't bill your Chutes account right now.", 'chutes_billing_required')
    })

    const result = await composeSendMessage({ content: 'Hello' })

    expect(result).toEqual({ sent: false })
    expect(deps.onBillingError).toHaveBeenCalledWith('chutes_billing_required')
    expect(deps.showAlert).not.toHaveBeenCalled()
    // The user message stays (it was stored); no empty assistant node.
    const assistants = [...useMessageGraphStore.getState().nodes.values()].filter((n) => n.message.sender === 'assistant')
    expect(assistants.map((n) => n.id)).toEqual(['a1'])
  })

  it('ignores blank input and double sends while one is running', async () => {
    setup()
    storeEchoesClientId()
    expect(await composeSendMessage({ content: '   ' })).toEqual({ sent: false })

    let finish!: () => void
    vi.mocked(api.sendMessage).mockImplementation((params) => new Promise<void>((resolve) => {
      finish = () => {
        params.onDone('done', undefined)
        resolve()
      }
    }))
    const first = composeSendMessage({ content: 'One' })
    const second = await composeSendMessage({ content: 'Two' })
    expect(second).toEqual({ sent: false })
    await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1))
    finish()
    await first
  })
})

describe('system prompt composition', () => {
  it('sends custom instructions plus the chat system prompt, decrypting the chat prompt on demand', async () => {
    setup({ getSystemPrompt: undefined })
    storeEchoesClientId()
    useUserSettingsStore.setState({ customInstructions: 'Answer in British English.' })
    useMessageGraphStore.getState().updateCurrentChat({
      system_prompt: undefined,
      system_prompt_encrypted: 'sp-ct',
      system_prompt_iv: 'sp-iv',
      system_prompt_enc_version: 3,
    })
    const decrypt = vi.spyOn(EncryptionService, 'decryptMessage').mockResolvedValue('You review Rust code.')
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onDone('ok', undefined)
    })

    await composeSendMessage({ content: 'Look at this' })

    expect(decrypt).toHaveBeenCalledWith({ encryptedContent: 'sp-ct', iv: 'sp-iv', enc_version: 3 }, 'user-1', Aad.systemPrompt(CHAT_ID))
    expect(vi.mocked(api.sendMessage).mock.calls[0][0].systemPrompt).toBe('Answer in British English.\n\nYou review Rust code.')
    // Decrypted once, then kept in memory.
    expect(useMessageGraphStore.getState().currentChat?.system_prompt).toBe('You review Rust code.')
  })

  it('sends null when there are no instructions', async () => {
    setup({ getSystemPrompt: undefined })
    expect(await resolveSystemPrompt()).toBeNull()
  })

  it('uses only the custom instructions when the chat has no system prompt', async () => {
    setup({ getSystemPrompt: undefined })
    useUserSettingsStore.setState({ customInstructions: 'Be terse.' })
    expect(await resolveSystemPrompt()).toBe('Be terse.')
  })
})

describe('chat switch during a send', () => {
  it('still generates and stores the reply in its chat when the user leaves while the message saves', async () => {
    const deps = setup()
    vi.mocked(api.storeMessage).mockImplementation(async (payload) => {
      if (payload.sender === 'user') {
        // The user opens another chat while their message is being stored.
        useMessageGraphStore.getState().reset({ keepInFlightStream: true })
        useMessageGraphStore.getState().loadChat('other-chat', [], null)
      }
      return { id: payload.client_id!, status: 'stored', has_siblings: false, is_fork: false }
    })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk('late reply')
      params.onDone('late reply', undefined)
    })
    const onUserMessageCreated = vi.fn()

    const result = await composeSendMessage({ content: 'Then leave', onUserMessageCreated })

    expect(result).toEqual({ sent: true })
    expect(onUserMessageCreated).toHaveBeenCalled()
    const stores = vi.mocked(api.storeMessage).mock.calls.map((c) => c[0])
    expect(stores.map((p) => [p.chatId, p.sender])).toEqual([[CHAT_ID, 'user'], [CHAT_ID, 'assistant']])
    expect(stores[1].parent_message_id).toBe(stores[0].client_id)
    // The other chat's graph and stream state are untouched.
    const s = useMessageGraphStore.getState()
    expect(s.chatId).toBe('other-chat')
    expect(s.nodes.size).toBe(0)
    expect(s.streaming.active).toBe(false)
    expect(deps.showAlert).not.toHaveBeenCalled()
  })
})

describe('multi-model compare', () => {
  it('sends to each model in parallel, stores the replies as siblings, and activates the picked one', async () => {
    const deps = setup({
      getMultiModelEnabled: () => true,
      getMultiModelConfig: () => [{ modelId: 'model-b', requests: 1 }],
      getReasoningEnabled: () => true,
    })
    storeEchoesClientId()
    let assistantStores = 0
    vi.mocked(api.storeMessage).mockImplementation(async (payload) => {
      if (payload.sender === 'assistant') assistantStores += 1
      return { id: payload.sender === 'user' ? payload.client_id! : `stored-${payload.model}`, status: 'stored', has_siblings: assistantStores > 1, is_fork: false }
    })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk(`reply from ${params.model}`)
      params.onDone(`reply from ${params.model}`, undefined)
    })

    const result = await composeSendMessage({ content: 'Compare' })

    expect(result).toEqual({ sent: true })
    const sends = vi.mocked(api.sendMessage).mock.calls.map((c) => c[0])
    expect(sends.map((s) => s.model)).toEqual(['model-a', 'model-b'])
    // The reasoning toggle only goes to models that support reasoning.
    expect(sends.map((s) => s.enableThinking)).toEqual([true, undefined])

    const stores = vi.mocked(api.storeMessage).mock.calls.map((c) => c[0]).filter((p) => p.sender === 'assistant')
    const userId = vi.mocked(api.storeMessage).mock.calls[0][0].client_id
    expect(stores.map((s) => [s.model, s.is_reroll, s.order_index, s.parent_message_id])).toEqual([
      ['model-a', false, 0, userId],
      ['model-b', true, 1, userId],
    ])

    const mm = useMessageGraphStore.getState().multiModel
    expect(mm.showResults).toBe(true)
    expect([...mm.results.values()].map((r) => [r.modelId, r.messageId])).toEqual([
      ['model-a', 'stored-model-a'],
      ['model-b', 'stored-model-b'],
    ])
    expect(deps.onReplyStored).toHaveBeenCalledWith(CHAT_ID)

    await selectMultiModelBranch('secondary-0-0')

    expect(api.activateReroll).toHaveBeenCalledWith('stored-model-b')
    const s = useMessageGraphStore.getState()
    expect(s.activeLeafId).toBe('stored-model-b')
    expect(s.multiModel.showResults).toBe(false)
  })

  async function compareTwo() {
    setup({ getMultiModelEnabled: () => true, getMultiModelConfig: () => [{ modelId: 'model-b', requests: 1 }] })
    vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({
      id: payload.sender === 'user' ? payload.client_id! : `stored-${payload.model}`, status: 'stored', has_siblings: false, is_fork: false,
    }))
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk(`reply from ${params.model}`)
      params.onDone(`reply from ${params.model}`, undefined)
    })
    await composeSendMessage({ content: 'Compare' })
    return vi.mocked(api.storeMessage).mock.calls[0][0].client_id!
  }

  it('discards every compared reply in one batch delete and closes the panel', async () => {
    const userId = await compareTwo()
    vi.mocked(api.deleteMessagesBatch).mockResolvedValue({
      status: 'ok', deleted_message_ids: ['stored-model-a', 'stored-model-b'], missing_message_ids: [], new_active_message_id: userId,
    } as any)

    await discardMultiModelResults()

    expect(api.deleteMessagesBatch).toHaveBeenCalledWith(CHAT_ID, ['stored-model-a', 'stored-model-b'])
    expect(api.deleteMessage).not.toHaveBeenCalled()
    const s = useMessageGraphStore.getState()
    expect(s.nodes.has('stored-model-a')).toBe(false)
    expect(s.nodes.has('stored-model-b')).toBe(false)
    expect(s.activeLeafId).toBe(userId)
    expect(s.multiModel.showResults).toBe(false)
  })

  it('keeps the panel and says so when the discard fails', async () => {
    await compareTwo()
    vi.mocked(api.deleteMessagesBatch).mockRejectedValue(new Error('boom'))
    await discardMultiModelResults()
    const s = useMessageGraphStore.getState()
    expect(s.multiModel.showResults).toBe(true)
    expect(s.nodes.has('stored-model-a')).toBe(true)
  })
})

describe('fork and duplicate', () => {
  const copied = (chat: Partial<api.ChatDetail> & { id: string }) => ({ chat: chat as api.ChatDetail, messageIdMap: new Map<string, string>() })

  it('forks at a message (server copy, browser rebind) and lists the new chat with its decrypted title', async () => {
    setup()
    vi.spyOn(EncryptionService, 'decryptMessage').mockResolvedValue('Chat')
    vi.mocked(copyChat).mockResolvedValue(copied({
      id: 'forked', title_encrypted: 'ct', title_iv: 'iv', title_enc_version: 3, active_message_id: 'u1-copy',
    }))

    const chat = await forkAtMessage('u1')

    expect(copyChat).toHaveBeenCalledWith({ sourceChatId: CHAT_ID, scope: { kind: 'fork', messageId: 'u1' }, creds: { userId: 'user-1' } })
    expect(chat).toMatchObject({ id: 'forked', title: 'Chat', active_message_id: 'u1-copy' })
    expect(EncryptionService.decryptMessage).toHaveBeenCalledWith(expect.anything(), 'user-1', Aad.title('forked'))
    expect(useChatListStore.getState().chats[0].id).toBe('forked')
  })

  it('lists a fork with its preview line right away (the forked path ends at the message)', async () => {
    setup()
    vi.spyOn(EncryptionService, 'decryptMessage').mockResolvedValue('Chat')
    vi.mocked(copyChat).mockResolvedValue(copied({ id: 'forked', active_message_id: 'a1-copy' }))
    await forkAtMessage('a1')
    // Reasoning stripped, like every preview.
    expect(useChatListStore.getState().findChat('forked')?.lastMessage).toBe('first reply')
  })

  it("lists a duplicate with the source chat's preview", async () => {
    setup()
    useChatListStore.getState().updateFinalizedPreview(CHAT_ID, 'first reply')
    vi.mocked(copyChat).mockResolvedValue(copied({ id: 'copy' }))
    await duplicateChat(CHAT_ID)
    expect(useChatListStore.getState().findChat('copy')?.lastMessage).toBe('first reply')
  })

  it('refuses to fork a message that is not saved yet, and reports a failed fork', async () => {
    const deps = setup()
    useMessageGraphStore.getState().updateNodeStatus('a1', 'pending')
    expect(await forkAtMessage('a1')).toBeNull()
    expect(copyChat).not.toHaveBeenCalled()

    vi.mocked(copyChat).mockRejectedValue(new Error('Message not found'))
    expect(await forkAtMessage('u1')).toBeNull()
    expect(deps.showAlert).toHaveBeenLastCalledWith('Message not found', { type: 'error' })
  })

  it('duplicates a whole chat', async () => {
    setup()
    vi.mocked(copyChat).mockResolvedValue(copied({ id: 'copy' }))
    const chat = await duplicateChat(CHAT_ID)
    expect(copyChat).toHaveBeenCalledWith(expect.objectContaining({ sourceChatId: CHAT_ID, scope: { kind: 'duplicate' } }))
    expect(chat).toMatchObject({ id: 'copy', title: null })
    expect(useChatListStore.getState().findChat('copy')).toBeDefined()
  })
})
