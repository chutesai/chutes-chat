import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', () => ({
  storeMessage: vi.fn(),
  deleteMessage: vi.fn(),
  sendMessage: vi.fn(),
  updateMessage: vi.fn(),
  formatSseError: (error: string) => error,
}))

import * as api from '@/lib/api'
import { Aad, EncryptionService } from '@/lib/encryption'
import type { Message } from '@/lib/types'
import { useMessageGraphStore } from './messageGraphStore'
import {
  _resolveParentId,
  cancelStreaming,
  executeStream,
  finalizeStreamedNode,
  ParentStoreRejectedError,
  ParentStoreTimeoutError,
} from './streamingHandler'

const CREDS = { userId: 'user-1' }
const ENCRYPTED = { encryptedContent: 'ciphertext', iv: 'iv', salt: '', enc_version: 3 as const }

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return { ...overrides } as Message
}

const baseParams = (chatId: string) => ({
  chatId,
  message: 'Hello',
  messageHistory: [],
  model: 'mock-model',
  maxTokens: 1024,
  parentNodeId: null,
  creds: CREDS,
})

function storeEchoesClientId() {
  vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({
    id: payload.client_id!,
    status: 'stored',
    has_siblings: false,
    is_fork: false,
    parent_message_id: null,
    active_message_id: payload.client_id,
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  useMessageGraphStore.getState().reset()
  vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue(ENCRYPTED)
})

afterEach(() => {
  vi.restoreAllMocks()
  useMessageGraphStore.getState().reset()
})

describe('finalizeStreamedNode', () => {
  function addStreamingNode(chatId: string, clientId: string) {
    const store = useMessageGraphStore.getState()
    store.loadChat(chatId, [], null)
    store.addNode(makeMessage({ id: clientId, chatId, content: 'Draft', sender: 'assistant', timestamp: '2026-03-13T00:00:00.000Z' }), null, 'streaming')
  }

  it('requests atomic reroll activation and stores enc_version 3 ciphertext', async () => {
    const chatId = 'chat-reroll-finalize'
    const clientId = '11111111-1111-4111-8111-111111111111'
    addStreamingNode(chatId, clientId)
    vi.mocked(api.storeMessage).mockResolvedValue({ id: clientId, status: 'stored', has_siblings: true, is_fork: true })

    const result = await finalizeStreamedNode({
      chatId, clientId, content: 'Final reroll', isReroll: true, activateReroll: true, creds: CREDS, clearStreaming: true,
    })

    expect(result?.storedId).toBe(clientId)
    expect(EncryptionService.encryptMessage).toHaveBeenCalledWith('Final reroll', 'user-1', Aad.message(chatId, clientId))
    expect(api.storeMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId,
      client_id: clientId,
      is_reroll: true,
      activate_reroll: true,
      encryptedContent: 'ciphertext',
      salt: '',
      enc_version: 3,
    }))
    const node = useMessageGraphStore.getState().nodes.get(clientId)
    expect(node?.status).toBe('stored')
    expect(node?.message.content).toBe('Final reroll')
  })

  it('does not request activation for non-reroll stores', async () => {
    const chatId = 'chat-normal-finalize'
    const clientId = '22222222-2222-4222-8222-222222222222'
    addStreamingNode(chatId, clientId)
    vi.mocked(api.storeMessage).mockResolvedValue({ id: clientId, status: 'stored', has_siblings: false, is_fork: false })

    await finalizeStreamedNode({ chatId, clientId, content: 'Final reply', creds: CREDS, clearStreaming: true })

    expect(api.storeMessage).toHaveBeenCalledWith(expect.objectContaining({
      client_id: clientId, is_reroll: undefined, activate_reroll: undefined,
    }))
  })

  it('deletes the stored row when the node was discarded during the store (TOCTOU)', async () => {
    const chatId = 'chat-toctou'
    const clientId = '33333333-3333-4333-8333-333333333333'
    addStreamingNode(chatId, clientId)
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set([clientId]), abortController: new AbortController() })
    vi.mocked(api.storeMessage).mockImplementation(async () => {
      // The user discards (Stop without keep) while the store is in flight.
      useMessageGraphStore.getState().removeNode(clientId, false)
      return { id: clientId, status: 'stored' }
    })
    vi.mocked(api.deleteMessage).mockResolvedValue({ message: 'deleted', new_active_message_id: null })

    const result = await finalizeStreamedNode({ chatId, clientId, content: 'Late', creds: CREDS })

    expect(result).toBeNull()
    expect(api.deleteMessage).toHaveBeenCalledWith(clientId)
  })
})

describe('_resolveParentId', () => {
  it('waits for the parent store and returns the server id', async () => {
    const chatId = 'chat-parent'
    useMessageGraphStore.getState().loadChat(chatId, [], null)
    useMessageGraphStore.getState().addNode(makeMessage({ id: 'local', chatId, content: 'u', sender: 'user', timestamp: 't' }), null, 'pending')
    useMessageGraphStore.getState().addPendingStore('local', Promise.resolve({ id: 'local' }))
    await expect(_resolveParentId('local')).resolves.toBe('local')
  })

  it('throws ParentStoreRejectedError when the parent store failed and its node is gone', async () => {
    useMessageGraphStore.getState().loadChat('chat-parent', [], null)
    const rejected = Promise.reject(new Error('500'))
    rejected.catch(() => {})
    useMessageGraphStore.getState().addPendingStore('gone', rejected)
    await expect(_resolveParentId('gone')).rejects.toBeInstanceOf(ParentStoreRejectedError)
  })

  it('throws ParentStoreTimeoutError when the parent is still unsaved after the wait', async () => {
    const chatId = 'chat-parent-timeout'
    useMessageGraphStore.getState().loadChat(chatId, [], null)
    useMessageGraphStore.getState().addNode(makeMessage({ id: 'slow', chatId, content: 'u', sender: 'user', timestamp: 't' }), null, 'pending')
    vi.useFakeTimers()
    try {
      useMessageGraphStore.getState().addPendingStore('slow', new Promise(() => {}))
      const assertion = expect(_resolveParentId('slow')).rejects.toBeInstanceOf(ParentStoreTimeoutError)
      await vi.advanceTimersByTimeAsync(15_001)
      await assertion
    } finally {
      vi.useRealTimers()
    }
  })
})

// Stream failures after the reply streamed in: visible text is kept and
// stored, with an error that says it was cut off; a failure with no visible
// text (nothing streamed, or reasoning only) leaves no node behind.
describe('executeStream failure after content streamed', () => {
  beforeEach(() => {
    storeEchoesClientId()
  })

  function streamThenFail(content: string, error: string, kind: api.SseErrorKind) {
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onStart?.({ generationId: 'gen-1', userMessageId: 'u', assistantMessageId: 'a' })
      params.onChunk(content, { generationId: 'gen-1', assistantMessageId: 'a', chunkIndex: 0 })
      params.onError(error, kind, content)
    })
  }

  it.each([
    ['stream_incomplete', 'Connection lost before response completed'],
    ['upstream_error', 'The model provider dropped the connection.'],
  ] as const)('keeps and stores the streamed reply on %s', async (kind, error) => {
    const chatId = `chat-kept-${kind}`
    useMessageGraphStore.setState({ chatId })
    streamThenFail('A whole reply that arrived.', error, kind)

    const result = await executeStream(baseParams(chatId))

    expect(result.storedId).toBeDefined()
    expect(result.partialKept).toBe(true)
    expect(result.streamError).toContain(error)
    expect(result.streamError).toContain('cut off')
    expect(api.storeMessage).toHaveBeenCalledTimes(1)
    const post = useMessageGraphStore.getState()
    const assistant = Array.from(post.nodes.values()).filter((n) => n.message.sender === 'assistant')
    expect(assistant).toHaveLength(1)
    expect(assistant[0].message.content).toBe('A whole reply that arrived.')
    expect(assistant[0].status).toBe('stored')
    expect(post.streaming.active).toBe(false)
  })

  it('drops a reasoning-only partial and does not store it', async () => {
    const chatId = 'chat-reasoning-only'
    useMessageGraphStore.setState({ chatId })
    streamThenFail('<think>still thinking', 'Connection lost before response completed', 'stream_incomplete')

    const result = await executeStream(baseParams(chatId))

    expect(result.storedId).toBeUndefined()
    expect(result.error).toBe(true)
    expect(result.streamErrorKind).toBe('stream_incomplete')
    expect(api.storeMessage).not.toHaveBeenCalled()
    const post = useMessageGraphStore.getState()
    expect(Array.from(post.nodes.values()).filter((n) => n.message.sender === 'assistant')).toHaveLength(0)
    expect(post.streaming.active).toBe(false)
  })

  it('reports a reply that streamed but could not be saved', async () => {
    const chatId = 'chat-store-failed'
    useMessageGraphStore.setState({ chatId })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk('Full reply')
      params.onDone('Full reply', { generationId: 'gen-1', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })
    vi.mocked(api.storeMessage).mockRejectedValue(new Error('500'))

    const result = await executeStream(baseParams(chatId))

    expect(result.storedId).toBeUndefined()
    expect(result.error).toBe(true)
    expect(result.streamError).toMatch(/could not be saved/)
  })
})

describe('executeStream success', () => {
  it('streams, stores under the parent with the generation id, and passes the system prompt and sampling through', async () => {
    const chatId = 'chat-success'
    const user = makeMessage({ id: 'user-1', chatId, content: 'Hi', sender: 'user', timestamp: '2026-03-13T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [user], user.id)
    storeEchoesClientId()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onStart?.({ generationId: 'gen-9', userMessageId: 'u', assistantMessageId: 'a' })
      params.onChunk('Hello ')
      params.onChunk('there')
      params.onDone('Hello there', { generationId: 'gen-9', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })
    const onStored = vi.fn()

    const result = await executeStream({
      ...baseParams(chatId),
      parentNodeId: user.id,
      systemPrompt: 'Be terse.',
      temperature: 0.4,
      samplingParams: { top_p: 0.9 },
      enableThinking: false,
      onStored,
    })

    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: 'Be terse.', temperature: 0.4, samplingParams: { top_p: 0.9 }, enableThinking: false,
    }))
    expect(result.content).toBe('Hello there')
    expect(result.finishReason).toBe('stop')
    expect(api.storeMessage).toHaveBeenCalledWith(expect.objectContaining({
      sender: 'assistant', parent_message_id: user.id, generation_id: 'gen-9', model: 'mock-model', enc_version: 3,
    }))
    const s = useMessageGraphStore.getState()
    expect(s.activeLeafId).toBe(result.storedId)
    expect(s.nodes.get(result.storedId!)?.parentId).toBe(user.id)
    expect(onStored).toHaveBeenCalledWith(expect.objectContaining({ id: result.storedId }))
  })
})

// A chat switch while a send was still storing its user message
// (before the stream started) must not drop the reply: it is generated in
// the background and stored in its own chat, never touching the open chat.
describe('executeStream after a chat switch', () => {
  it('still streams and stores the reply in the chat it was sent from', async () => {
    useMessageGraphStore.getState().loadChat('chat-b', [], null)
    storeEchoesClientId()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      expect(params.signal?.aborted).toBe(false)
      params.onChunk('Background reply')
      params.onDone('Background reply', undefined)
    })

    const result = await executeStream({ ...baseParams('chat-a'), parentNodeId: 'user-in-a' })

    expect(api.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'chat-a' }))
    expect(result.storedId).toBeTruthy()
    expect(api.storeMessage).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'chat-a', sender: 'assistant', parent_message_id: 'user-in-a',
    }))
    const s = useMessageGraphStore.getState()
    expect(s.chatId).toBe('chat-b')
    expect(s.nodes.size).toBe(0)
    expect(s.streaming.active).toBe(false)
  })
})

// Stop pressed while the user message is still persisting tears down
// streaming fully, with the installed controller.
describe('executeStream stop-during-send teardown', () => {
  it('tears down streaming when the installed controller was aborted before the stream started', async () => {
    const chatId = 'chat-stop-during-send'
    useMessageGraphStore.setState({ chatId })
    const installedController = new AbortController()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: installedController })
    installedController.abort()

    const result = await executeStream(baseParams(chatId))

    expect(result.aborted).toBe(true)
    expect(result.abortController).toBe(installedController)
    expect(api.sendMessage).not.toHaveBeenCalled()
    const post = useMessageGraphStore.getState()
    expect(post.streaming.active).toBe(false)
    expect(post.streaming.abortController).toBeNull()
    expect(post.nodes.size).toBe(0)
  })
})

describe('cancelStreaming (Stop)', () => {
  it('aborts the /send fetch signal and keeps the partial reply', async () => {
    const chatId = 'chat-stop-keep'
    useMessageGraphStore.setState({ chatId })
    storeEchoesClientId()
    let signal: AbortSignal | undefined
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      signal = params.signal
      params.onChunk('Partial answer')
      // The user presses Stop mid-stream.
      cancelStreaming(true)
      params.onError('aborted', 'aborted')
    })
    const controller = new AbortController()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: controller })

    const result = await executeStream(baseParams(chatId))

    // The fetch's signal is aborted, which cancels the upstream request.
    expect(signal?.aborted).toBe(true)
    expect(result.aborted).toBe(true)
    expect(result.storedId).toBeDefined()
    expect(api.storeMessage).toHaveBeenCalledWith(expect.objectContaining({ encryptedContent: 'ciphertext' }))
    expect(EncryptionService.encryptMessage).toHaveBeenCalledWith('Partial answer', 'user-1', expect.objectContaining({ kind: 'message' }))
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
  })

  it('discards the partial reply on Stop without keep', async () => {
    const chatId = 'chat-stop-discard'
    useMessageGraphStore.setState({ chatId })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk('Partial answer')
      cancelStreaming(false)
      params.onError('aborted', 'aborted')
    })
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })

    const result = await executeStream(baseParams(chatId))

    expect(result.storedId).toBeUndefined()
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(useMessageGraphStore.getState().nodes.size).toBe(0)
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
  })

  it('finalizes multi-model streams that have content into results', () => {
    useMessageGraphStore.setState({ chatId: 'chat-mm-stop' })
    const a = new AbortController()
    const b = new AbortController()
    useMessageGraphStore.getState().setMultiModel({
      active: true,
      streams: new Map([
        ['primary', { content: 'From A', isStreaming: true, modelId: 'model-a', parentMessageId: 'u1' }],
        ['secondary-0-0', { content: '', isStreaming: true, modelId: 'model-b' }],
      ]),
      abortControllers: new Map([['primary', a], ['secondary-0-0', b]]),
    })

    cancelStreaming(true)

    expect(a.signal.aborted).toBe(true)
    expect(b.signal.aborted).toBe(true)
    const mm = useMessageGraphStore.getState().multiModel
    expect(mm.showResults).toBe(true)
    expect([...mm.results.keys()]).toEqual(['primary'])
    expect(mm.results.get('primary')).toMatchObject({ content: 'From A', modelId: 'model-a', parentMessageId: 'u1' })
  })
})

// An upstream 429/503/402 fails before the first token: the server's
// `error` frame arrives with no content and must be reported, not dropped.
describe('executeStream server error before the first chunk', () => {
  it('reports the server error and its kind instead of an empty result', async () => {
    const chatId = 'chat-upstream-402'
    useMessageGraphStore.setState({ chatId })
    const serverMessage = 'Your Chutes balance is too low. Add funds on chutes.ai to keep chatting.'
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onStart?.({ generationId: 'gen-1', userMessageId: 'u-1', assistantMessageId: 'a-1' })
      params.onError(serverMessage, 'chutes_balance', '')
    })

    const result = await executeStream(baseParams(chatId))

    expect(result.storedId).toBeUndefined()
    expect(result.aborted).toBe(false)
    expect(result.error).toBe(true)
    expect(result.streamError).toBe(serverMessage)
    expect(result.streamErrorKind).toBe('chutes_balance')
    expect(api.storeMessage).not.toHaveBeenCalled()
    const post = useMessageGraphStore.getState()
    expect(post.nodes.size).toBe(0)
    expect(post.streaming.active).toBe(false)
  })
})
