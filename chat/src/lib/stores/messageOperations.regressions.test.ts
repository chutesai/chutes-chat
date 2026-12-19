import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Regression tests for message operations.
 */

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    formatSseError: actual.formatSseError,
    isChutesBillingKind: actual.isChutesBillingKind,
    activateReroll: vi.fn(async (messageId: string) => ({ status: 'ok', activated_id: messageId, active_message_id: messageId })),
    updateMessage: vi.fn(async (messageId: string) => ({ id: messageId, is_edited: true })),
    storeMessage: vi.fn(async () => ({ id: 'stored-id', has_siblings: false, is_fork: false })),
    deleteMessage: vi.fn(async () => ({ message: 'deleted', new_active_message_id: null, switched_to_sibling: false })),
    deleteSiblings: vi.fn(async () => ({ message: 'deleted', deleted_count: 1, total_messages_deleted: 1, new_active_message_id: null })),
    getEncryptedMessages: vi.fn(async () => ({ messages: [], active_message_id: null })),
    getMessageTreeMetadata: vi.fn(async () => ({ chat_id: '', active_message_id: null, total_messages: 0, messages: [] })),
    updateChatCachedSummary: vi.fn(async () => ({})),
    deleteChatCachedSummary: vi.fn(async () => ({})),
    sendMessage: vi.fn(),
  }
})

// Mock only `decryptMessages` (keeping the real DecryptAbortedError) so the
// cancellation tests can drive the abort path without real crypto.
vi.mock('@/lib/utils/encryptionHelper', async () => {
  const actual = await vi.importActual<typeof import('@/lib/utils/encryptionHelper')>('@/lib/utils/encryptionHelper')
  return { ...actual, decryptMessages: vi.fn(async () => ({ messages: [], failedCount: 0 })) }
})

vi.mock('./streamingHandler', async () => {
  const actual = await vi.importActual<typeof import('./streamingHandler')>('./streamingHandler')
  return { ...actual, executeContinueStream: vi.fn(), executeStream: vi.fn() }
})

import * as api from '@/lib/api'
import { EncryptionService } from '@/lib/encryption'
import type { Chat, Message } from '@/lib/types'
import { decryptMessages, DecryptAbortedError } from '@/lib/utils/encryptionHelper'
import { useChatListStore } from './chatListStore'
import { cachedSummaryWipeGuard, clearAllCachedSummaries } from './cachedSummaryState'
import { useMessageGraphStore } from './messageGraphStore'
import {
  composeSendMessage,
  continueMessage,
  deleteMessage,
  deleteSiblings,
  editMessage,
  initMessageOperations,
  isDeleteInFlight,
  loadCachedSummary,
  loadChat as opsLoadChat,
  loadFullTree,
  rerollMessage,
  resetMessageOperationsState,
  switchBranch,
} from './messageOperations'
import { executeContinueStream, executeStream } from './streamingHandler'

const ENCRYPTED = { encryptedContent: 'ciphertext', iv: 'iv', salt: '', enc_version: 3 as const }

function makeMessage(overrides: Partial<Message> & Pick<Message, 'id' | 'chatId' | 'content' | 'sender' | 'timestamp'>): Message {
  return { ...overrides } as Message
}

function makeChat(overrides: Partial<Chat> & Pick<Chat, 'id'>): Chat {
  return { title: null, ...overrides } as Chat
}

describe('messageOperations regressions', () => {
  let baseDeps: Parameters<typeof initMessageOperations>[0]

  beforeEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    resetMessageOperationsState()
    // mockReturnValue from an earlier test survives clearAllMocks.
    vi.mocked(api.activateReroll).mockImplementation(async (id: string) => ({ status: 'ok', activated_id: id, active_message_id: id }))
    useMessageGraphStore.getState().reset()
    useChatListStore.getState().reset()
    baseDeps = {
      getCredentials: () => ({ userId: 'user-1' }),
      getModel: () => 'test-model',
      getModelParams: () => ({ temperature: 0.7, max_tokens: 128, top_p: 1 }),
      getAdjustedParams: () => new Set<string>(),
      getReasoningEnabled: () => false,
      getStripReasoningFromHistory: () => false,
      getSystemPrompt: () => null,
      showAlert: vi.fn(),
      showConfirm: vi.fn(async () => true),
      showChoice: vi.fn(async () => null),
      getMultiModelEnabled: () => false,
      getMultiModelConfig: () => [],
      getPrimaryModelRequests: () => 1,
      getAvailableModels: () => [],
    }
    initMessageOperations(baseDeps)
  })

  it('continues an off-active assistant leaf using that branch history', async () => {
    const chatId = 'chat-off-branch'
    const root = makeMessage({ id: 'user-root', chatId, content: 'Root user message', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const activeAssistant = makeMessage({ id: 'assistant-active', chatId, content: 'Active assistant reply', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id, has_siblings: true })
    const inactiveAssistant = makeMessage({ id: 'assistant-inactive', chatId, content: 'Inactive assistant reply', sender: 'assistant', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: root.id, has_siblings: true, is_fork: true })

    useMessageGraphStore.getState().loadChat(chatId, [root, activeAssistant, inactiveAssistant], activeAssistant.id)
    vi.mocked(executeContinueStream).mockResolvedValue({ content: '', aborted: false })

    await continueMessage(inactiveAssistant.id, 'api')

    expect(api.activateReroll).toHaveBeenCalledWith(inactiveAssistant.id)
    expect(executeContinueStream).toHaveBeenCalledTimes(1)
    const params = vi.mocked(executeContinueStream).mock.calls[0][0]
    expect(params.existingMessageId).toBe(inactiveAssistant.id)
    expect(params.messageHistory.map((entry) => entry.content)).toEqual([root.content, inactiveAssistant.content])
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
  })

  it('blocks a mid-chain continue (the message has replies)', async () => {
    const chatId = 'chat-mid-continue'
    const root = makeMessage({ id: 'user-root', chatId, content: 'hello', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const reply = makeMessage({ id: 'assistant-1', chatId, content: 'first', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id })
    const followUp = makeMessage({ id: 'user-2', chatId, content: 'and?', sender: 'user', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: reply.id })
    useMessageGraphStore.getState().loadChat(chatId, [root, reply, followUp], followUp.id)

    await continueMessage(reply.id, 'api')

    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(executeContinueStream).not.toHaveBeenCalled()
    expect(baseDeps.showAlert).toHaveBeenCalledWith(expect.stringContaining('has replies'), { type: 'warning' })
  })

  it('passes the composed system prompt and the model the reply used into continue', async () => {
    const chatId = 'chat-continue-prompt'
    const reply = makeMessage({ id: 'a1', chatId, content: 'part one', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', model: 'reply-model' })
    useMessageGraphStore.getState().loadChat(chatId, [reply], reply.id)
    initMessageOperations({ ...baseDeps, getSystemPrompt: async () => 'Be terse.' })
    vi.mocked(executeContinueStream).mockResolvedValue({ content: 'part one two', aborted: false })

    await continueMessage(reply.id, 'prompt')

    expect(vi.mocked(executeContinueStream).mock.calls[0][0]).toMatchObject({
      systemPrompt: 'Be terse.', model: 'reply-model', mode: 'prompt', creds: { userId: 'user-1' },
    })
  })

  it('threads a real AbortSignal through decrypt and cancels it on a chat switch', async () => {
    const capturedSignals: (AbortSignal | undefined)[] = []
    vi.mocked(decryptMessages).mockImplementation((_rows, _chatId, _creds, signal?: AbortSignal) => {
      capturedSignals.push(signal)
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (signal?.aborted) reject(new DecryptAbortedError())
          else resolve({ messages: [], failedCount: 0 })
        }, 5)
      })
    })

    const loadA = opsLoadChat('chat-A')
    const loadB = opsLoadChat('chat-B')
    await Promise.all([loadA, loadB])

    expect(capturedSignals).toHaveLength(2)
    expect(capturedSignals[0]).toBeInstanceOf(AbortSignal)
    expect(capturedSignals[0]!.aborted).toBe(true)
    expect(capturedSignals[1]!.aborted).toBe(false)
    expect(useMessageGraphStore.getState().chatId).toBe('chat-B')
  })

  it('aborts and supersedes a concurrent decrypt of the same chat', async () => {
    const capturedSignals: AbortSignal[] = []
    vi.mocked(decryptMessages).mockImplementation((_rows, _chatId, _creds, signal?: AbortSignal) => {
      capturedSignals.push(signal!)
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (signal?.aborted) reject(new DecryptAbortedError())
          else resolve({ messages: [], failedCount: 0 })
        }, 5)
      })
    })

    await Promise.all([opsLoadChat('chat-same'), opsLoadChat('chat-same')])

    expect(capturedSignals).toHaveLength(2)
    expect(capturedSignals[0].aborted).toBe(true)
    expect(capturedSignals[1].aborted).toBe(false)
  })

  it('loads the active path the server repaired, then the newest leaf under it', async () => {
    const chatId = 'chat-load'
    const u = makeMessage({ id: 'u', chatId, content: 'u', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'a', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'u' })
    vi.mocked(api.getEncryptedMessages).mockResolvedValue({ messages: [], active_message_id: 'u' })
    vi.mocked(decryptMessages).mockResolvedValue({ messages: [u, a], failedCount: 1 })

    await opsLoadChat(chatId)

    const s = useMessageGraphStore.getState()
    expect(s.chatId).toBe(chatId)
    expect(s.activeLeafId).toBe('a')
    expect(baseDeps.showAlert).toHaveBeenCalledWith('1 message could not be decrypted and will not be displayed.', { type: 'warning' })
  })

  it('does not let a stale off-graph reroll abort the newer chat load', async () => {
    const chatA = 'chat-reroll-stale-a'
    const rootA = makeMessage({ id: 'root-a', chatId: chatA, content: 'A', sender: 'assistant', timestamp: '2026-07-24T12:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatA, [rootA], rootA.id)

    let resolveActivation!: (value: api.ActivateRerollResult) => void
    vi.mocked(api.activateReroll).mockReturnValue(new Promise((resolve) => { resolveActivation = resolve }))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const staleReroll = rerollMessage('off-graph-message')
    await vi.waitFor(() => expect(api.activateReroll).toHaveBeenCalledWith('off-graph-message'))

    const chatB = 'chat-reroll-current-b'
    const rootB = makeMessage({ id: 'root-b', chatId: chatB, content: 'B', sender: 'assistant', timestamp: '2026-07-24T12:00:01.000Z' })
    const winningTask = useMessageGraphStore.getState().beginChatLoadTask(chatB)
    useMessageGraphStore.getState().loadChat(chatB, [rootB], rootB.id, winningTask.taskId)

    resolveActivation({ status: 'ok', activated_id: 'off-graph-message', active_message_id: 'off-graph-message' })
    await staleReroll

    const state = useMessageGraphStore.getState()
    expect(winningTask.signal.aborted).toBe(false)
    expect(state.isChatLoadTaskCurrent(chatB, winningTask.taskId)).toBe(true)
    expect(state.chatId).toBe(chatB)
    expect(state.nodes.has(rootB.id)).toBe(true)
  })

  it('rerolls an assistant reply under its server parent with the original user turn', async () => {
    const chatId = 'chat-reroll'
    const u = makeMessage({ id: 'u', chatId, content: 'question', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'answer', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'u', model: 'old-model' })
    useMessageGraphStore.getState().loadChat(chatId, [u, a], a.id)
    vi.mocked(executeStream).mockResolvedValue({ storedId: 'a2', content: 'new answer', aborted: false })

    await rerollMessage(a.id)

    const params = vi.mocked(executeStream).mock.calls[0][0]
    expect(params).toMatchObject({ isReroll: true, parentNodeId: 'u', message: 'question', model: 'test-model' })
    expect(params.messageHistory.map((e) => e.content)).toEqual(['question'])
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)

    // With "use the selected model for rerolls" off, the reply's own model is used.
    initMessageOperations({ ...baseDeps, getUsePrimaryModelForRerolls: () => false })
    await rerollMessage(a.id)
    expect(vi.mocked(executeStream).mock.calls[1][0].model).toBe('old-model')
  })

  it('drops a cached-summary commit from a superseded same-chat task', async () => {
    const chatId = 'chat-summary-race'
    const root = makeMessage({ id: 'summary-root', chatId, content: 'Current text', sender: 'assistant', timestamp: '2026-07-24T12:00:00.000Z' })
    const staleTask = useMessageGraphStore.getState().beginChatLoadTask(chatId)
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id, staleTask.taskId)

    let resolveSummary!: (value: string) => void
    const decryptSpy = vi.spyOn(EncryptionService, 'decryptMessage').mockReturnValue(new Promise((resolve) => { resolveSummary = resolve }))
    const staleCommit = loadCachedSummary({
      id: chatId, cached_summary_encrypted: 'ciphertext', cached_summary_iv: 'iv', cached_summary_message_ids: [root.id], cached_summary_enc_version: 3,
    }, { chatId, taskId: staleTask.taskId })
    await vi.waitFor(() => expect(decryptSpy).toHaveBeenCalledTimes(1))

    const currentTask = useMessageGraphStore.getState().beginChatLoadTask(chatId)
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id, currentTask.taskId)
    resolveSummary('stale summary')
    await staleCommit

    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
  })

  it('drops full-tree metadata from a superseded same-chat task', async () => {
    const chatId = 'chat-full-tree-race'
    const root = makeMessage({ id: 'tree-root', chatId, content: 'Current text', sender: 'assistant', timestamp: '2026-07-24T12:00:00.000Z' })
    const staleTask = useMessageGraphStore.getState().beginChatLoadTask(chatId)
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id, staleTask.taskId)

    let resolveTree!: (value: api.MessageTreeMetadataResponse) => void
    vi.mocked(api.getMessageTreeMetadata).mockReturnValue(new Promise((resolve) => { resolveTree = resolve }))
    const staleCommit = loadFullTree({ chatId, taskId: staleTask.taskId })
    await vi.waitFor(() => expect(api.getMessageTreeMetadata).toHaveBeenCalledWith(chatId))

    const currentTask = useMessageGraphStore.getState().beginChatLoadTask(chatId)
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id, currentTask.taskId)
    resolveTree({
      chat_id: chatId, active_message_id: null, total_messages: 2,
      messages: [{
        id: 'stale-tree-node', sender: 'assistant', timestamp: '2026-07-24T12:00:01.000Z', parent_id: root.id,
        has_siblings: false, is_fork: false, is_on_active_path: false, content_length: 10,
      }],
    })
    await staleCommit

    expect(useMessageGraphStore.getState().nodes.has('stale-tree-node')).toBe(false)
  })

  it('loads the full tree as skeleton nodes and reports truncation', async () => {
    const chatId = 'chat-full-tree'
    const root = makeMessage({ id: 'r', chatId, content: 'root', sender: 'user', timestamp: '2026-07-24T12:00:00.000Z', has_siblings: false })
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id)
    vi.mocked(api.getMessageTreeMetadata).mockResolvedValue({
      chat_id: chatId, active_message_id: 'r', total_messages: 3, truncated: true,
      messages: [
        { id: 'r', parent_id: null, sender: 'user', timestamp: root.timestamp, is_on_active_path: true, has_siblings: true, is_fork: false, content_length: 4 },
        { id: 'b', parent_id: 'r', sender: 'assistant', timestamp: '2026-07-24T12:00:01.000Z', is_on_active_path: false, has_siblings: false, is_fork: false, content_length: 40, model: 'm' },
      ],
    })

    const complete = await loadFullTree()

    expect(complete).toBe(false)
    const s = useMessageGraphStore.getState()
    expect(s.nodes.get('b')).toMatchObject({ parentId: 'r', contentLoaded: false })
    expect(s.nodes.get('b')?.message).toMatchObject({ content: '', content_length: 40, model: 'm' })
    expect(s.nodes.get('r')?.message.has_siblings).toBe(true)
  })

  it('blocks edit mutations while streaming is active', async () => {
    const chatId = 'chat-edit-guard'
    const message = makeMessage({ id: 'user-edit', chatId, content: 'Editable', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [message], message.id)
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: null })

    expect(await editMessage(message.id, 'Updated')).toBeNull()
    expect(api.updateMessage).not.toHaveBeenCalled()
  })

  it('edits in place with enc_version 3 ciphertext, and says so when the server refuses (409)', async () => {
    const chatId = 'chat-edit-with-replies'
    const userMessage = makeMessage({ id: 'user-edit', chatId, content: 'Editable', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const reply = makeMessage({ id: 'assistant-reply', chatId, content: 'Existing reply', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: userMessage.id })
    useMessageGraphStore.getState().loadChat(chatId, [userMessage, reply], reply.id)
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue(ENCRYPTED)

    expect(await editMessage(userMessage.id, 'Updated')).toBe(userMessage.id)
    expect(api.updateMessage).toHaveBeenCalledWith(userMessage.id, { encrypted_content: 'ciphertext', iv: 'iv', salt: '', enc_version: 3 })
    expect(useMessageGraphStore.getState().nodes.get(userMessage.id)?.message).toMatchObject({ content: 'Updated', isEdited: true })

    vi.mocked(api.updateMessage).mockRejectedValueOnce(Object.assign(new Error('Message has replies'), { status: 409 }))
    expect(await editMessage(userMessage.id, 'Again')).toBeNull()
    expect(baseDeps.showAlert).toHaveBeenCalledWith(expect.stringContaining('new branch'), { type: 'warning' })
  })

  it('saves an edit as a new branch beside the original and activates it', async () => {
    const chatId = 'chat-edit-branch'
    const u = makeMessage({ id: 'u', chatId, content: 'Original', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'Reply', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'u' })
    const u2 = makeMessage({ id: 'u2', chatId, content: 'Follow up', sender: 'user', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: 'a' })
    useMessageGraphStore.getState().loadChat(chatId, [u, a, u2], u2.id)
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue(ENCRYPTED)
    vi.mocked(api.storeMessage).mockResolvedValueOnce({ id: 'u2b', has_siblings: true, is_fork: true })

    const forkId = await editMessage(u2.id, 'Different follow up', true)

    expect(forkId).toBe('u2b')
    expect(api.storeMessage).toHaveBeenCalledWith(expect.objectContaining({ sender: 'user', parent_message_id: 'a', enc_version: 3 }))
    expect(api.activateReroll).toHaveBeenCalledWith('u2b')
    const s = useMessageGraphStore.getState()
    expect(s.activeLeafId).toBe('u2b')
    expect(s.nodes.get('u2')?.message.has_siblings).toBe(true)
    expect(s.nodes.get('a')?.childIds.sort()).toEqual(['u2', 'u2b'])
  })

  it('allows deleting the only root message', async () => {
    const chatId = 'chat-delete-root'
    const rootMessage = makeMessage({ id: 'root-delete', chatId, content: 'Root', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [rootMessage], rootMessage.id)

    await deleteMessage(rootMessage.id)

    expect(api.deleteMessage).toHaveBeenCalledWith(rootMessage.id, { cascade: false })
    expect(useMessageGraphStore.getState().nodes.has(rootMessage.id)).toBe(false)
  })

  it('asks whether to delete what follows, and cascades when chosen', async () => {
    const chatId = 'chat-delete-cascade'
    const u = makeMessage({ id: 'u', chatId, content: 'u', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'a', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'u' })
    useMessageGraphStore.getState().loadChat(chatId, [u, a], a.id)
    initMessageOperations({ ...baseDeps, showChoice: vi.fn(async () => 'cascade') })

    await deleteMessage(u.id)

    expect(api.deleteMessage).toHaveBeenCalledWith('u', { cascade: true })
    expect(useMessageGraphStore.getState().nodes.size).toBe(0)
  })

  it('preserves the cached summary when deleting an unrelated message', async () => {
    const chatId = 'chat-delete-keep-summary'
    const summarized = makeMessage({ id: 'summary-covered', chatId, content: 'Old context', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const unrelated = makeMessage({ id: 'latest-message', chatId, content: 'Latest', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: summarized.id })
    const chat = makeChat({ id: chatId, cached_summary_encrypted: 'cipher', cached_summary_iv: 'iv', cached_summary_message_ids: [summarized.id] })
    useMessageGraphStore.getState().loadChat(chatId, [summarized, unrelated], unrelated.id)
    useMessageGraphStore.getState().setCurrentChat(chat)
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 'Cached summary', message_ids: [summarized.id] } })
    useChatListStore.getState().setChats([chat])

    await deleteMessage(unrelated.id)

    expect(useMessageGraphStore.getState().context.cachedSummary).toEqual({ text: 'Cached summary', message_ids: [summarized.id] })
    expect(useChatListStore.getState().findChat(chatId)?.cached_summary_message_ids).toEqual([summarized.id])
  })

  it('clears the cached summary when deleting a summarized message', async () => {
    const chatId = 'chat-delete-clear-summary'
    const summarized = makeMessage({ id: 'summary-covered', chatId, content: 'Old context', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const latest = makeMessage({ id: 'latest-message', chatId, content: 'Latest', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: summarized.id })
    const chat = makeChat({ id: chatId, cached_summary_encrypted: 'cipher', cached_summary_iv: 'iv', cached_summary_message_ids: [summarized.id] })
    useMessageGraphStore.getState().loadChat(chatId, [summarized, latest], latest.id)
    useMessageGraphStore.getState().setCurrentChat(chat)
    useMessageGraphStore.getState().setContext({ cachedSummary: { text: 'Cached summary', message_ids: [summarized.id] } })
    useChatListStore.getState().setChats([chat])

    await deleteMessage(summarized.id, false, { skipConfirm: true })

    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
    expect(useMessageGraphStore.getState().currentChat?.cached_summary_message_ids).toBeUndefined()
    expect(useChatListStore.getState().findChat(chatId)?.cached_summary_message_ids).toBeUndefined()
  })

  it('re-checks for a running generation after the confirm', async () => {
    const chatId = 'chat-delete-send-during-confirm'
    const root = makeMessage({ id: 'root', chatId, content: 'Root', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    useMessageGraphStore.getState().loadChat(chatId, [root], root.id)
    initMessageOperations({
      ...baseDeps,
      showConfirm: vi.fn(async () => {
        useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })
        return true
      }),
    })

    await deleteMessage(root.id)

    expect(api.deleteMessage).not.toHaveBeenCalled()
    expect(baseDeps.showAlert).toHaveBeenCalledWith('Cannot delete messages while a response is generating.', { type: 'warning' })
  })

  // The deleted messages stay on screen until the DELETE answers, so a
  // Continue or send could start on (or under) one of them.
  it('keeps generation out of a chat until its pending delete is reconciled', async () => {
    const chatId = 'chat-delete-in-flight'
    const root = makeMessage({ id: 'root', chatId, content: 'Root', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'A', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id, has_siblings: true })
    const b = makeMessage({ id: 'b', chatId, content: 'B', sender: 'assistant', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: root.id, has_siblings: true, is_fork: true })
    useMessageGraphStore.getState().setCurrentChat(makeChat({ id: chatId }))
    useMessageGraphStore.getState().loadChat(chatId, [root, a, b], b.id)
    vi.mocked(executeContinueStream).mockResolvedValue({ content: 'more', aborted: false })

    let finishDelete!: (value: api.DeleteMessageResult) => void
    vi.mocked(api.deleteMessage).mockReturnValueOnce(new Promise((resolve) => { finishDelete = resolve }))
    const deleting = deleteMessage(b.id, true, { skipConfirm: true })
    expect(api.deleteMessage).toHaveBeenCalledWith(b.id, { cascade: true })
    expect(isDeleteInFlight(chatId)).toBe(true)

    await continueMessage(b.id)
    const composed = await composeSendMessage({ content: 'Next' })

    expect(executeContinueStream).not.toHaveBeenCalled()
    expect(composed).toEqual({ sent: false })
    expect(useMessageGraphStore.getState().streaming.active).toBe(false)
    expect(baseDeps.showAlert).toHaveBeenCalledWith('A delete is still in progress. Try again in a moment.', { type: 'warning' })

    finishDelete({ message: 'deleted', new_active_message_id: a.id, switched_to_sibling: true })
    await deleting
    expect(isDeleteInFlight(chatId)).toBe(false)
    expect(useMessageGraphStore.getState().nodes.has(b.id)).toBe(false)
    expect(useMessageGraphStore.getState().activeLeafId).toBe(a.id)
    expect(useMessageGraphStore.getState().nodes.get(a.id)?.message.has_siblings).toBe(false)

    // A failed delete releases the chat too.
    vi.mocked(api.deleteMessage).mockRejectedValueOnce(new Error('offline'))
    await deleteMessage(a.id, false, { skipConfirm: true })
    expect(isDeleteInFlight(chatId)).toBe(false)

    await continueMessage(a.id)
    expect(executeContinueStream).toHaveBeenCalledTimes(1)
    expect(vi.mocked(executeContinueStream).mock.calls[0][0].existingMessageId).toBe(a.id)
  })

  it('deletes the siblings that exist once the dialog closes, not the ones shown in it', async () => {
    const chatId = 'chat-delete-siblings-late-reroll'
    const root = makeMessage({ id: 'root', chatId, content: 'Root', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'A', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id, has_siblings: true })
    const b = makeMessage({ id: 'b', chatId, content: 'B', sender: 'assistant', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: root.id, has_siblings: true, is_fork: true })
    useMessageGraphStore.getState().loadChat(chatId, [root, a, b], a.id)
    vi.mocked(api.deleteSiblings).mockResolvedValueOnce({ message: 'deleted', deleted_count: 2, total_messages_deleted: 2, new_active_message_id: a.id })
    initMessageOperations({
      ...baseDeps,
      showConfirm: vi.fn(async () => {
        // A reroll finishes and stores a newer sibling while the dialog is open.
        const c = makeMessage({ id: 'c', chatId, content: 'C', sender: 'assistant', timestamp: '2026-03-10T00:00:03.000Z', parent_message_id: root.id, has_siblings: true, is_fork: true })
        useMessageGraphStore.getState().addNode(c, root.id, 'stored')
        return true
      }),
    })

    await deleteSiblings(a.id, 'right')

    expect(api.deleteSiblings).toHaveBeenCalledWith(a.id, 'right')
    expect([...useMessageGraphStore.getState().nodes.keys()].sort()).toEqual(['a', 'root'])
    expect(useMessageGraphStore.getState().nodes.get('a')?.message.has_siblings).toBe(false)
  })

  it('does not reuse or save a summary built under settings wiped mid-send', async () => {
    const chatId = 'chat-summary-wiped-mid-send'
    const root = makeMessage({ id: 'root', chatId, content: 'Root', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'A', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: root.id })
    useMessageGraphStore.getState().setCurrentChat(makeChat({ id: chatId }))
    useMessageGraphStore.getState().loadChat(chatId, [root, a], a.id)
    vi.spyOn(EncryptionService, 'encryptMessage').mockResolvedValue(ENCRYPTED)
    const generated_summary = { text: 'OLD SETTINGS SUMMARY', message_ids: [root.id] }

    // Without a wipe the summary is used, encrypted and saved.
    vi.mocked(executeContinueStream).mockImplementationOnce(async (params) => {
      params.onContextStats?.({ generated_summary })
      return { content: 'A more', aborted: false }
    })
    await continueMessage(a.id)
    expect(useMessageGraphStore.getState().context.cachedSummary).toEqual(generated_summary)
    await vi.waitFor(() => expect(api.updateChatCachedSummary).toHaveBeenCalledTimes(1))
    expect(api.updateChatCachedSummary).toHaveBeenCalledWith(chatId, expect.objectContaining({
      encrypted_content: 'ciphertext', message_ids: [root.id], enc_version: 3, invalidate_snapshot: false,
    }))
    // The plaintext summary is never part of the persisted stats.
    expect(useMessageGraphStore.getState().currentChat?.last_context_stats?.generated_summary).toBeNull()

    // The user changes the summary settings while the next send is running.
    vi.mocked(executeContinueStream).mockImplementationOnce(async (params) => {
      clearAllCachedSummaries(chatId)
      params.onContextStats?.({ generated_summary })
      return { content: 'A more more', aborted: false }
    })
    await continueMessage(a.id)
    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()
    expect(useMessageGraphStore.getState().context.contextStats?.generated_summary).toBeNull()
    expect(api.updateChatCachedSummary).toHaveBeenCalledTimes(1)
  })

  it('does not hydrate a summary snapshot taken before a settings wipe', async () => {
    const chatId = 'chat-summary-snapshot-before-wipe'
    const snapshot = {
      cached_summary_encrypted: 'old-ct', cached_summary_iv: 'iv', cached_summary_salt: '',
      cached_summary_message_ids: ['m1'], cached_summary_enc_version: 3,
    }
    vi.spyOn(EncryptionService, 'decryptMessage').mockResolvedValue('OLD SETTINGS SUMMARY')

    const summaryNotWiped = cachedSummaryWipeGuard(chatId)
    clearAllCachedSummaries(chatId)
    await opsLoadChat(chatId, undefined, snapshot, summaryNotWiped)
    expect(useMessageGraphStore.getState().context.cachedSummary).toBeUndefined()

    await opsLoadChat(chatId, undefined, snapshot, cachedSummaryWipeGuard(chatId))
    expect(useMessageGraphStore.getState().context.cachedSummary?.text).toBe('OLD SETTINGS SUMMARY')
  })

  it('switches branch through activate-reroll and drops the previous branch stats', async () => {
    const chatId = 'chat-switch'
    const u = makeMessage({ id: 'u', chatId, content: 'u', sender: 'user', timestamp: '2026-03-10T00:00:00.000Z' })
    const a = makeMessage({ id: 'a', chatId, content: 'a', sender: 'assistant', timestamp: '2026-03-10T00:00:01.000Z', parent_message_id: 'u', has_siblings: true })
    const b = makeMessage({ id: 'b', chatId, content: 'b', sender: 'assistant', timestamp: '2026-03-10T00:00:02.000Z', parent_message_id: 'u', has_siblings: true, is_fork: true })
    useMessageGraphStore.getState().loadChat(chatId, [u, a, b], b.id)
    useMessageGraphStore.getState().setContext({ contextStats: { final_tokens: 10 } })

    await switchBranch(a.id)

    expect(api.activateReroll).toHaveBeenCalledWith(a.id)
    expect(useMessageGraphStore.getState().activeLeafId).toBe(a.id)
    expect(useMessageGraphStore.getState().context.contextStats).toBeUndefined()
  })
})
