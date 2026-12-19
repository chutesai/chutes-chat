import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    formatSseError: actual.formatSseError,
    isChutesBillingKind: actual.isChutesBillingKind,
    ApiError: actual.ApiError,
    storeMessage: vi.fn(),
    sendMessage: vi.fn(),
    generateImage: vi.fn(),
    deleteFile: vi.fn(async () => {}),
    activateReroll: vi.fn(async (id: string) => ({ status: 'ok', activated_id: id, active_message_id: id })),
  }
})
vi.mock('@/lib/file-upload', () => ({ uploadEncryptedFile: vi.fn() }))
vi.mock('@/lib/media', () => ({ inspectImage: vi.fn(async () => ({ width: 64, height: 32, thumbnail: null })), imageDataUrlForModel: vi.fn() }))

import * as api from '@/lib/api'
import { clearAttachmentContent, rememberAttachmentContent } from '@/lib/attachments'
import { EncryptionService } from '@/lib/encryption'
import { uploadEncryptedFile } from '@/lib/file-upload'
import type { Message } from '@/lib/types'
import { useImageGenerationStore } from './imageGenerationStore'
import { useMessageGraphStore } from './messageGraphStore'
import {
  generateImageMessage,
  initMessageOperations,
  rerollMessage,
  resetMessageOperationsState,
  retryImageGeneration,
  stopGeneration,
} from './messageOperations'

const CHAT_ID = 'chat-image'
const showAlert = vi.fn()

function setup(messages: Message[] = []) {
  initMessageOperations({
    getCredentials: () => ({ userId: 'user-1' }),
    getModel: () => 'text-model',
    getModelParams: () => ({}),
    getAdjustedParams: () => new Set(),
    getReasoningEnabled: () => false,
    getStripReasoningFromHistory: () => true,
    showAlert,
    showConfirm: vi.fn(async () => true),
    showChoice: vi.fn(async () => null),
  })
  const store = useMessageGraphStore.getState()
  store.setCurrentChat({ id: CHAT_ID, title: 'Chat', system_prompt: null })
  store.loadChat(CHAT_ID, messages, messages.at(-1)?.id ?? null)
}

let uploads = 0
beforeEach(() => {
  vi.clearAllMocks()
  uploads = 0
  resetMessageOperationsState()
  clearAttachmentContent()
  useMessageGraphStore.getState().reset()
  useImageGenerationStore.getState().reset()
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({ encryptedContent: content, iv: 'iv', salt: '', enc_version: 3 }))
  vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({ id: payload.client_id!, status: 'stored', has_siblings: Boolean(payload.is_reroll), is_fork: Boolean(payload.is_reroll) }))
  vi.mocked(uploadEncryptedFile).mockImplementation(async () => {
    uploads += 1
    return { file_id: `gen-${uploads}`, thumbnail_id: `gen-${uploads}-t`, metadata: { name: 'image.png', mime: 'image/png', size: 4, kind: 'image' } }
  })
  vi.mocked(api.generateImage).mockResolvedValue({ b64: btoa('png'), mime: 'image/png', model: 'img/flux', width: 64, height: 32 })
})

afterEach(() => vi.restoreAllMocks())

function storedPayload(call: number) {
  const args = vi.mocked(api.storeMessage).mock.calls[call][0]
  const text = args.encryptedContent
  return { args, payload: text.startsWith('{') ? JSON.parse(text) : text }
}

describe('image mode', () => {
  it('stores the prompt, generates with the image model, uploads, and stores the image reply', async () => {
    setup()
    const result = await generateImageMessage({ prompt: 'a lighthouse at dusk', model: 'img/flux' })
    expect(result).toEqual({ sent: true })

    expect(api.generateImage).toHaveBeenCalledWith(expect.objectContaining({ model: 'img/flux', prompt: 'a lighthouse at dusk' }))
    expect(vi.mocked(api.generateImage).mock.calls[0][0]).not.toHaveProperty('input_images')
    expect(vi.mocked(uploadEncryptedFile).mock.calls[0][0]).toMatchObject({ purpose: 'generated', metadata: { kind: 'image', prompt: 'a lighthouse at dusk', model: 'img/flux' } })

    const user = storedPayload(0)
    expect(user.args.sender).toBe('user')
    expect(user.payload).toBe('a lighthouse at dusk')
    const reply = storedPayload(1)
    expect(reply.args).toMatchObject({ sender: 'assistant', model: 'img/flux', parent_message_id: user.args.client_id, file_ids: ['gen-1'] })
    expect(reply.payload).toEqual({
      v: 1, text: '',
      images: [{ file_id: 'gen-1', prompt: 'a lighthouse at dusk', model: 'img/flux', mime: 'image/png', width: 64, height: 32, thumbnail_id: 'gen-1-t' }],
    })
    const s = useMessageGraphStore.getState()
    expect(s.activeLeafId).toBe(reply.args.client_id)
    expect(s.nodes.get(s.activeLeafId!)?.message.images?.[0].file_id).toBe('gen-1')
    expect(s.streaming.active).toBe(false)
  })

  it('attached images make it an edit (input_images, edit_of)', async () => {
    setup()
    rememberAttachmentContent('photo-1', { dataUrl: 'data:image/png;base64,UEhPVE8=' })
    await generateImageMessage({
      prompt: 'make it night',
      model: 'img/edit',
      attachments: [{ file_id: 'photo-1', name: 'photo.png', mime: 'image/png', size: 5, kind: 'image' }],
    })
    expect(vi.mocked(api.generateImage).mock.calls[0][0].input_images).toEqual(['data:image/png;base64,UEhPVE8='])
    expect(storedPayload(0).args.file_ids).toEqual(['photo-1'])
    expect(storedPayload(1).payload.images[0].edit_of).toBe('photo-1')
  })

  it('a failure removes the placeholder, keeps the prompt, and Retry uses the same model', async () => {
    setup()
    vi.mocked(api.generateImage).mockRejectedValueOnce(new api.ApiError('The image model is busy.', 503))
    const result = await generateImageMessage({ prompt: 'a cat', model: 'img/flux' })
    expect(result).toEqual({ sent: true })
    const failure = useImageGenerationStore.getState().failure
    expect(failure).toMatchObject({ chatId: CHAT_ID, model: 'img/flux', prompt: 'a cat', message: 'The image model is busy.' })
    expect(api.storeMessage).toHaveBeenCalledTimes(1) // the user message only
    const s = useMessageGraphStore.getState()
    expect([...s.nodes.values()].map((n) => n.message.sender)).toEqual(['user'])
    expect(s.streaming.active).toBe(false)

    expect(await retryImageGeneration()).toBe(true)
    expect(vi.mocked(api.generateImage).mock.calls[1][0].model).toBe('img/flux')
    expect(storedPayload(1).args).toMatchObject({ parent_message_id: failure!.parentId, is_reroll: false })
    expect(useImageGenerationStore.getState().failure).toBeNull()
  })

  it('regenerating an image reply re-runs its image model as a new version', async () => {
    const image = { file_id: 'old', prompt: 'a cat', model: 'img/flux' }
    setup([
      { id: 'u1', chatId: CHAT_ID, content: 'a cat', sender: 'user', timestamp: '2026-01-01T00:00:00.000Z' },
      { id: 'a1', chatId: CHAT_ID, content: '', sender: 'assistant', model: 'img/flux', images: [image], parent_message_id: 'u1', timestamp: '2026-01-01T00:00:01.000Z' },
    ])
    await rerollMessage('a1')
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(vi.mocked(api.generateImage).mock.calls[0][0]).toMatchObject({ model: 'img/flux', prompt: 'a cat' })
    const reply = storedPayload(0)
    expect(reply.args).toMatchObject({ sender: 'assistant', parent_message_id: 'u1', is_reroll: true, activate_reroll: true, model: 'img/flux' })
    const s = useMessageGraphStore.getState()
    expect(s.nodes.get('u1')?.childIds).toHaveLength(2)
    expect(s.activeLeafId).toBe(reply.args.client_id)
  })

  it('Stop aborts the request without recording a failure', async () => {
    setup()
    vi.mocked(api.generateImage).mockImplementation(({ signal }) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    const pending = generateImageMessage({ prompt: 'slow', model: 'img/flux' })
    await vi.waitFor(() => expect(api.generateImage).toHaveBeenCalled())
    stopGeneration(true)
    await pending
    expect(useImageGenerationStore.getState().failure).toBeNull()
    expect([...useMessageGraphStore.getState().nodes.values()].map((n) => n.message.sender)).toEqual(['user'])
  })
})
