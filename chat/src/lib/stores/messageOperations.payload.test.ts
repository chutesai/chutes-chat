import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    formatSseError: actual.formatSseError,
    FileNotFoundError: actual.FileNotFoundError,
    getFile: vi.fn(async (id: string) => { throw new actual.FileNotFoundError(id) }),
    isChutesBillingKind: actual.isChutesBillingKind,
    storeMessage: vi.fn(),
    sendMessage: vi.fn(),
    updateMessage: vi.fn(async (id: string) => ({ id, is_edited: true })),
    activateReroll: vi.fn(async (id: string) => ({ status: 'ok', activated_id: id, active_message_id: id })),
    getEncryptedMessages: vi.fn(),
    getMessageContentBatch: vi.fn(),
  }
})

import * as api from '@/lib/api'
import { EncryptionService } from '@/lib/encryption'
import type { Message } from '@/lib/types'
import { useMessageGraphStore } from './messageGraphStore'
import { clearAttachmentContent, rememberAttachmentContent } from '@/lib/attachments'
import {
  composeSendMessage,
  continueMessage,
  editMessage,
  initMessageOperations,
  loadChat,
  loadVisibleNodeContent,
  resetMessageOperationsState,
} from './messageOperations'

const CHAT_ID = 'chat-payload'
const alertSpy = vi.fn()
const ATTACHMENT = { file_id: 'f1', name: 'a.png', mime: 'image/png', size: 5, kind: 'image' as const }
const IMAGE = { file_id: 'g1', prompt: 'a cat', model: 'img' }
const CITATION = { url: 'https://example.com', title: 'Example' }

function msg(id: string, sender: 'user' | 'assistant', second: number, parent?: string, extra?: Partial<Message>): Message {
  return { id, chatId: CHAT_ID, content: `${id} text`, sender, timestamp: `2026-03-10T00:00:0${second}.000Z`, parent_message_id: parent, ...extra } as Message
}

function setup(models: Array<{ id: string; input_modalities?: string[] }> = []) {
  initMessageOperations({
    getAvailableModels: () => models,
    getCredentials: () => ({ userId: 'user-1' }),
    getModel: () => 'model-a',
    getModelParams: () => ({}),
    getAdjustedParams: () => new Set(),
    getReasoningEnabled: () => false,
    getStripReasoningFromHistory: () => true,
    showAlert: alertSpy,
    showConfirm: vi.fn(async () => true),
    showChoice: vi.fn(async () => null),
  })
  const store = useMessageGraphStore.getState()
  store.setCurrentChat({ id: CHAT_ID, title: 'Chat', system_prompt: null })
  store.loadChat(CHAT_ID, [
    msg('u1', 'user', 0, undefined, { attachments: [ATTACHMENT] }),
    msg('a1', 'assistant', 1, 'u1', { images: [IMAGE], citations: [CITATION] }),
  ], 'a1')
}

beforeEach(() => {
  vi.clearAllMocks()
  clearAttachmentContent()
  resetMessageOperationsState()
  useMessageGraphStore.getState().reset()
  // "Encrypt" = identity, so the stored payload is readable in assertions.
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({
    encryptedContent: content, iv: 'iv', salt: '', enc_version: 3,
  }))
  vi.spyOn(EncryptionService, 'decryptMessage').mockImplementation(async (payload) => payload.encryptedContent)
  vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({ id: payload.client_id!, status: 'stored', has_siblings: true, is_fork: true }))
})

afterEach(() => vi.restoreAllMocks())

describe('structured payloads through the message operations', () => {
  it('an in-place edit replaces the text and keeps the attachments', async () => {
    setup()
    await editMessage('u1', 'new question', false)
    const stored = JSON.parse(vi.mocked(api.updateMessage).mock.calls[0][1].encrypted_content)
    expect(stored).toEqual({ v: 1, text: 'new question', attachments: [ATTACHMENT] })
    expect(useMessageGraphStore.getState().nodes.get('u1')?.message).toMatchObject({ content: 'new question', attachments: [ATTACHMENT] })
  })

  it('an edit saved as a new branch keeps the images and citations of a reply', async () => {
    setup()
    const newId = await editMessage('a1', 'better reply', true)
    expect(newId).toBeTruthy()
    const call = vi.mocked(api.storeMessage).mock.calls[0][0]
    expect(JSON.parse(call.encryptedContent)).toEqual({ v: 1, text: 'better reply', images: [IMAGE], citations: [CITATION] })
    // The branch links the same files as the original.
    expect(call.file_ids).toEqual(['g1'])
    expect(useMessageGraphStore.getState().nodes.get(newId!)?.message.images).toEqual([IMAGE])
  })

  it('continue appends text and keeps the reply’s images', async () => {
    setup()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk(' more')
      params.onDone(' more', { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })
    await continueMessage('a1', 'api')
    const stored = JSON.parse(vi.mocked(api.updateMessage).mock.calls[0][1].encrypted_content)
    expect(stored).toEqual({ v: 1, text: 'a1 text more', images: [IMAGE], citations: [CITATION] })
  })

  it('loading a chat decodes structured rows and plain-text rows', async () => {
    setup()
    useMessageGraphStore.getState().reset()
    vi.mocked(api.getEncryptedMessages).mockResolvedValue({
      active_message_id: 'a9',
      messages: [
        { id: 'u9', sender: 'user', encrypted_content: 'plain text row', iv: 'iv', salt: '', enc_version: 3, timestamp: '2026-03-10T00:00:00.000Z' },
        {
          id: 'a9', sender: 'assistant', parent_message_id: 'u9', iv: 'iv', salt: '', enc_version: 3, timestamp: '2026-03-10T00:00:01.000Z',
          encrypted_content: JSON.stringify({ v: 1, text: 'see image', images: [IMAGE] }),
        },
      ],
    })
    await loadChat(CHAT_ID)
    const nodes = useMessageGraphStore.getState().nodes
    expect(nodes.get('u9')?.message).toMatchObject({ content: 'plain text row' })
    expect(nodes.get('u9')?.message.images).toBeUndefined()
    expect(nodes.get('a9')?.message).toMatchObject({ content: 'see image', images: [IMAGE] })
  })

  it('lazy content hydration decodes the payload', async () => {
    setup()
    const store = useMessageGraphStore.getState()
    store.addNodes([{ message: msg('u2', 'user', 2, 'a1', { content: '' }), parentId: 'a1', status: 'stored', contentLoaded: false }])
    vi.mocked(api.getMessageContentBatch).mockResolvedValue({
      messages: [{ id: 'u2', encrypted_content: JSON.stringify({ v: 1, text: 'with file', attachments: [ATTACHMENT] }), iv: 'iv', salt: '', enc_version: 3 }],
    })
    await loadVisibleNodeContent(['u2'])
    expect(useMessageGraphStore.getState().nodes.get('u2')?.message).toMatchObject({ content: 'with file', attachments: [ATTACHMENT] })
  })
})

describe('sending attachments', () => {
  const photo = { file_id: 'p1', name: 'photo.png', mime: 'image/png', size: 9, kind: 'image' as const, thumbnail_id: 'p1t' }
  const notes = { file_id: 'n1', name: 'notes.md', mime: 'text/markdown', size: 9, kind: 'text' as const }

  it('stores the attachments inside the encrypted payload, links the files, and sends content parts', async () => {
    setup([{ id: 'model-a', input_modalities: ['text', 'image'] }])
    rememberAttachmentContent('p1', { dataUrl: 'data:image/png;base64,UEhPVE8=' })
    rememberAttachmentContent('n1', { text: '# todo', truncated: false })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk('Nice photo')
      params.onDone('Nice photo', { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })

    const result = await composeSendMessage({ content: 'What is this?', attachments: [photo, notes] })

    expect(result).toEqual({ sent: true })
    const userStore = vi.mocked(api.storeMessage).mock.calls[0][0]
    expect(userStore.file_ids).toEqual(['p1', 'n1'])
    expect(JSON.parse(userStore.encryptedContent)).toEqual({ v: 1, text: 'What is this?', attachments: [photo, notes] })
    const send = vi.mocked(api.sendMessage).mock.calls[0][0]
    expect(send.message).toBe('What is this?')
    expect(send.messageHistory.at(-1)).toEqual({
      id: userStore.client_id,
      role: 'user',
      content: [
        { type: 'text', text: '[Attached image: photo.png]\n\n[Attached file: notes.md]\n```\n# todo\n```\n\nWhat is this?' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,UEhPVE8=' }, file_id: 'p1' },
      ],
    })
    // An earlier image that can't be fetched any more degrades to text.
    expect(send.messageHistory[0]).toEqual({ id: 'u1', role: 'user', content: '[image: a.png (no longer available)]\n\nu1 text' })
    const node = useMessageGraphStore.getState().nodes.get(userStore.client_id!)
    expect(node?.message.attachments).toEqual([photo, notes])
  })

  it('blocks images for a model without image input before anything is stored', async () => {
    setup([{ id: 'model-a', input_modalities: ['text'] }])
    const result = await composeSendMessage({ content: 'look', attachments: [photo] })
    expect(result).toEqual({ sent: false })
    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/can't read images/), { type: 'warning' })
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
  })

  it('sends attachments without text', async () => {
    setup([{ id: 'model-a', input_modalities: ['text'] }])
    rememberAttachmentContent('n1', { text: 'body', truncated: false })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onDone('ok', { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })
    expect(await composeSendMessage({ content: '', attachments: [notes] })).toEqual({ sent: true })
    expect(vi.mocked(api.sendMessage).mock.calls[0][0].messageHistory.at(-1)?.content).toBe('[Attached file: notes.md]\n```\nbody\n```')
  })
})
