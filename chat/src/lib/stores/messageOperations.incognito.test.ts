/**
 * An incognito chat runs every message operation on the graph alone: nothing is encrypted, stored, activated,
 * deleted or fetched on the server, while the model calls go out as for any chat.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  const refused = () => vi.fn(async () => { throw new Error('no storage call for an incognito chat') })
  return {
    formatSseError: actual.formatSseError,
    isChutesBillingKind: actual.isChutesBillingKind,
    ApiError: actual.ApiError,
    FileNotFoundError: actual.FileNotFoundError,
    sendMessage: vi.fn(),
    generateImage: vi.fn(),
    summarizeChatNow: vi.fn(),
    deleteFile: vi.fn(async () => {}),
    storeMessage: refused(),
    updateMessage: refused(),
    deleteMessage: refused(),
    deleteSiblings: refused(),
    deleteMessagesBatch: refused(),
    activateReroll: refused(),
    getEncryptedMessages: refused(),
    getMessageRerolls: refused(),
    getMessageSiblingsBatch: refused(),
    getMessageTreeMetadata: refused(),
    getMessageContentBatch: refused(),
    updateChatCachedSummary: refused(),
    deleteChatCachedSummary: refused(),
    createFile: refused(),
    uploadFileBlob: refused(),
    completeFile: refused(),
    forkChat: refused(),
    duplicateChat: refused(),
  }
})
vi.mock('@/lib/chat-copy', () => ({ copyChat: vi.fn(async () => { throw new Error('no copy of an incognito chat') }) }))
vi.mock('@/lib/media', () => ({ inspectImage: vi.fn(async () => ({ width: 8, height: 8, thumbnail: null })), imageDataUrlForModel: vi.fn() }))

import * as api from '@/lib/api'
import { EncryptionService } from '@/lib/encryption'
import { dropAllIncognitoFiles, getIncognitoFile, isIncognitoFileId, newIncognitoChat } from '@/lib/incognito'
import type { Message } from '@/lib/types'
import { useChatListStore } from './chatListStore'
import { useImageGenerationStore } from './imageGenerationStore'
import { useMessageGraphStore } from './messageGraphStore'
import {
  composeSendMessage,
  continueMessage,
  deleteMessage,
  deleteMessages,
  deleteSiblings,
  duplicateChat,
  editMessage,
  forkAtMessage,
  generateImageMessage,
  initMessageOperations,
  loadFullTree,
  rerollMessage,
  resetMessageOperationsState,
  selectMultiModelBranch,
  switchBranch,
} from './messageOperations'
import { executeStream } from './streamingHandler'
import { useUserSettingsStore } from './userSettingsStore'

const chat = newIncognitoChat({ model: 'model-a', context_max_tokens: 4096 })
const CHAT_ID = chat.id
const showAlert = vi.fn()
const onReplyStored = vi.fn()
let multiModel = false

function msg(id: string, sender: 'user' | 'assistant', second: number, parent?: string): Message {
  return { id, chatId: CHAT_ID, content: `${id} text`, sender, timestamp: `2026-03-10T00:00:0${second}.000Z`, parent_message_id: parent } as Message
}

function setup(messages: Message[] = []) {
  initMessageOperations({
    getCredentials: () => ({ userId: 'user-1' }),
    getModel: () => 'model-a',
    getModelParams: () => ({}),
    getAdjustedParams: () => new Set(),
    getReasoningEnabled: () => false,
    getStripReasoningFromHistory: () => true,
    showAlert,
    showConfirm: vi.fn(async () => true),
    showChoice: vi.fn(async () => 'single'),
    getAvailableModels: () => [{ id: 'model-a' }, { id: 'model-b' }],
    getMultiModelEnabled: () => multiModel,
    getMultiModelConfig: () => (multiModel ? [{ modelId: 'model-b', requests: 1 }] : []),
    getPrimaryModelRequests: () => 1,
    onReplyStored,
  })
  const store = useMessageGraphStore.getState()
  store.setCurrentChat(chat)
  store.loadChat(CHAT_ID, messages, messages.at(-1)?.id ?? null)
  // The graph holds an incognito chat's messages as kept.
  for (const m of messages) useMessageGraphStore.getState().updateNodeStatus(m.id, 'stored')
}

function replyWith(text: string) {
  vi.mocked(api.sendMessage).mockImplementation(async (params) => {
    params.onChunk(text)
    params.onDone(text, { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
  })
}

function graph() {
  return useMessageGraphStore.getState()
}

let encrypt: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  vi.clearAllMocks()
  multiModel = false
  resetMessageOperationsState()
  useMessageGraphStore.getState().reset()
  useChatListStore.getState().reset()
  useUserSettingsStore.getState().reset()
  useImageGenerationStore.getState().reset()
  encrypt = vi.spyOn(EncryptionService, 'encryptMessage')
})

afterEach(() => {
  vi.restoreAllMocks()
  dropAllIncognitoFiles()
})

describe('an incognito chat', () => {
  it('sends with its settings, keeps both messages in the graph and stores nothing', async () => {
    setup()
    replyWith('Hello back')

    expect(await composeSendMessage({ content: 'Hello' })).toEqual({ sent: true })

    const call = vi.mocked(api.sendMessage).mock.calls[0][0]
    expect(call.chatId).toBe(CHAT_ID)
    expect(call.chatSettings).toEqual({ model: 'model-a', context_max_tokens: 4096 })
    const nodes = [...graph().nodes.values()]
    expect(nodes.map((n) => [n.message.sender, n.message.content, n.status])).toEqual([
      ['user', 'Hello', 'stored'],
      ['assistant', 'Hello back', 'stored'],
    ])
    expect(graph().activeLeafId).toBe(nodes[1].id)
    expect(onReplyStored).toHaveBeenCalledWith(CHAT_ID)
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(encrypt).not.toHaveBeenCalled()
    expect(useChatListStore.getState().chats).toEqual([])
  })

  it('a reply whose incognito chat ended before it went out is never sent', async () => {
    setup()
    replyWith('never')
    useMessageGraphStore.getState().reset()
    const result = await executeStream({
      chatId: CHAT_ID, message: 'Hello', messageHistory: [], model: 'model-a', maxTokens: 64, parentNodeId: null, creds: { userId: 'user-1' },
    })
    expect(result).toMatchObject({ storedId: undefined, aborted: true })
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('keeps a generated summary in memory only', async () => {
    setup()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onContextStats?.({ final_tokens: 10, generated_summary: { text: 'the summary', message_ids: ['x'] } } as never)
      params.onChunk('ok')
      params.onDone('ok', { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })
    await composeSendMessage({ content: 'Hi' })
    await vi.waitFor(() => expect(graph().context.cachedSummary).toEqual({ text: 'the summary', message_ids: ['x'] }))
    expect(api.updateChatCachedSummary).not.toHaveBeenCalled()
  })

  it('rerolls into a sibling kept beside the original, and discards the original when asked', async () => {
    setup([msg('u1', 'user', 0), msg('a1', 'assistant', 1, 'u1')])
    replyWith('Second take')

    await rerollMessage('a1')
    const siblings = graph().nodes.get('u1')!.childIds
    expect(siblings).toHaveLength(2)
    const fresh = siblings.find((id) => id !== 'a1')!
    expect(graph().nodes.get(fresh)!.message).toMatchObject({ content: 'Second take', has_siblings: true, is_fork: true })
    expect(graph().nodes.get('a1')!.message).toMatchObject({ has_siblings: true, is_fork: false })
    expect(graph().activeLeafId).toBe(fresh)

    await switchBranch('a1')
    expect(graph().activeLeafId).toBe('a1')

    replyWith('Third take')
    await rerollMessage('a1', { discardOriginal: true })
    expect(graph().nodes.has('a1')).toBe(false)
    expect(graph().nodes.get('u1')!.childIds).toHaveLength(2)
    expect(api.activateReroll).not.toHaveBeenCalled()
    expect(api.deleteMessage).not.toHaveBeenCalled()
    expect(api.storeMessage).not.toHaveBeenCalled()
  })

  it('continues a reply in place', async () => {
    setup([msg('u1', 'user', 0), msg('a1', 'assistant', 1, 'u1')])
    replyWith(' and more')
    await continueMessage('a1')
    expect(graph().nodes.get('a1')!.message.content).toBe('a1 text and more')
    expect(api.updateMessage).not.toHaveBeenCalled()
  })

  it('edits in place, as a new branch, and refuses an in-place edit of a message with replies', async () => {
    setup([msg('u1', 'user', 0), msg('a1', 'assistant', 1, 'u1')])
    expect(await editMessage('a1', 'edited reply')).toBe('a1')
    expect(graph().nodes.get('a1')!.message).toMatchObject({ content: 'edited reply', isEdited: true })

    const branch = await editMessage('u1', 'other question', true)
    expect(branch).not.toBeNull()
    expect(graph().nodes.get(branch!)!.message).toMatchObject({ content: 'other question', sender: 'user', has_siblings: true, is_fork: true })
    expect(graph().activeLeafId).toBe(branch)

    expect(await editMessage('u1', 'changed')).toBeNull()
    expect(showAlert).toHaveBeenCalledWith(expect.stringMatching(/has replies/), expect.anything())
    expect(graph().nodes.get('u1')!.message.content).toBe('u1 text')
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(api.updateMessage).not.toHaveBeenCalled()
  })

  it('deletes one message (its reply moves up), branches and a selection on the graph', async () => {
    setup([msg('u1', 'user', 0), msg('a1', 'assistant', 1, 'u1'), msg('u2', 'user', 2, 'a1'), msg('a2', 'assistant', 3, 'u2')])
    await deleteMessage('u2')
    expect(graph().nodes.has('u2')).toBe(false)
    expect(graph().nodes.get('a2')!.parentId).toBe('a1')

    replyWith('another')
    await rerollMessage('a1')
    const other = graph().nodes.get('u1')!.childIds.find((id) => id !== 'a1')!
    await deleteSiblings(other, 'all', { skipConfirm: true })
    expect(graph().nodes.get('u1')!.childIds).toEqual([other])

    expect(await deleteMessages(['u1'], { skipConfirm: true })).toBe(true)
    expect(graph().nodes.has('u1')).toBe(false)
    expect(graph().nodes.get(other)!.parentId).toBeNull()
    expect(api.deleteMessage).not.toHaveBeenCalled()
    expect(api.deleteSiblings).not.toHaveBeenCalled()
    expect(api.deleteMessagesBatch).not.toHaveBeenCalled()
  })

  it('keeps a compare send\'s replies as siblings and picks one', async () => {
    multiModel = true
    setup()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk(`from ${params.model}`)
      params.onDone(`from ${params.model}`)
    })
    await composeSendMessage({ content: 'Compare' })
    const results = graph().multiModel.results
    expect([...results.values()].map((r) => r.content).sort()).toEqual(['from model-a', 'from model-b'])
    const userId = [...graph().nodes.values()].find((n) => n.message.sender === 'user')!.id
    expect(graph().nodes.get(userId)!.childIds).toHaveLength(2)
    await selectMultiModelBranch([...results.keys()][1])
    expect(graph().multiModel.showResults).toBe(false)
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(api.activateReroll).not.toHaveBeenCalled()
  })

  it('keeps a generated image in memory', async () => {
    setup()
    vi.mocked(api.generateImage).mockResolvedValue({ b64: btoa('png-bytes'), mime: 'image/png', model: 'img/flux', width: 8, height: 8 })
    expect(await generateImageMessage({ prompt: 'a cat', model: 'img/flux' })).toEqual({ sent: true })
    const reply = [...graph().nodes.values()].find((n) => n.message.sender === 'assistant')!
    const image = reply.message.images![0]
    expect(isIncognitoFileId(image.file_id)).toBe(true)
    expect(new TextDecoder().decode(getIncognitoFile(image.file_id)!.bytes)).toBe('png-bytes')
    expect(reply.status).toBe('stored')
    expect(api.createFile).not.toHaveBeenCalled()
    expect(api.storeMessage).not.toHaveBeenCalled()
  })

  it('never reads the server for its tree, and is never forked or duplicated', async () => {
    setup([msg('u1', 'user', 0)])
    expect(await loadFullTree()).toBe(true)
    expect(await forkAtMessage('u1')).toBeNull()
    expect(await duplicateChat(CHAT_ID)).toBeNull()
    expect(api.getMessageTreeMetadata).not.toHaveBeenCalled()
    expect(api.forkChat).not.toHaveBeenCalled()
    expect(api.duplicateChat).not.toHaveBeenCalled()
  })
})
