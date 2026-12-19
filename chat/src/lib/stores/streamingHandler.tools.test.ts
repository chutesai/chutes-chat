import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    formatSseError: actual.formatSseError,
    isChutesBillingKind: actual.isChutesBillingKind,
    sendMessage: vi.fn(),
    storeMessage: vi.fn(),
    deleteFile: vi.fn(async () => {}),
    activateReroll: vi.fn(async (id: string) => ({ status: 'ok', activated_id: id, active_message_id: id })),
  }
})
vi.mock('@/lib/file-upload', () => ({ uploadEncryptedFile: vi.fn() }))
vi.mock('@/lib/media', () => ({ inspectImage: vi.fn(async () => ({ width: 8, height: 8, thumbnail: { bytes: new Uint8Array([1]), width: 8, height: 8 } })) }))

import * as api from '@/lib/api'
import { EncryptionService } from '@/lib/encryption'
import { peekDecryptedFileUrl } from '@/lib/file-decryption'
import { uploadEncryptedFile } from '@/lib/file-upload'
import type { Message } from '@/lib/types'
import { useMessageGraphStore } from './messageGraphStore'
import { composeSendMessage, initMessageOperations, resetMessageOperationsState } from './messageOperations'
import { executeStream } from './streamingHandler'

const CHAT_ID = 'chat-tools'
const CREDS = { userId: 'user-1' }
const PNG_B64 = btoa('fake-png-bytes')

function seed() {
  const store = useMessageGraphStore.getState()
  store.setCurrentChat({ id: CHAT_ID, title: 'Chat', system_prompt: null })
  store.loadChat(CHAT_ID, [{ id: 'u1', chatId: CHAT_ID, content: 'find cats', sender: 'user', timestamp: '2026-01-01T00:00:00.000Z' } as Message], 'u1')
}

beforeEach(() => {
  vi.clearAllMocks()
  resetMessageOperationsState()
  useMessageGraphStore.getState().reset()
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({ encryptedContent: content, iv: 'iv', salt: '', enc_version: 3 }))
  vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({ id: payload.client_id!, status: 'stored', has_siblings: false, is_fork: false }))
  vi.mocked(uploadEncryptedFile).mockImplementation(async () => ({ file_id: 'gen-file-1', thumbnail_id: 'gen-thumb-1', metadata: { name: 'image-1.png', mime: 'image/png', size: 14, kind: 'image' } }))
})

afterEach(() => vi.restoreAllMocks())

describe('tool frames during a reply', () => {
  it('shows tool status live, then stores citations, tool status and the uploaded image in the reply', async () => {
    seed()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })
    const live: Array<Partial<Message>> = []
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onToolStatus?.({ tool: 'web_search', query: 'cats', status: 'running' })
      const streaming = [...useMessageGraphStore.getState().nodes.values()].find((n) => n.status === 'streaming')!
      live.push({ ...streaming.message })
      params.onToolStatus?.({ tool: 'web_search', query: 'cats', status: 'done' })
      params.onCitations?.([{ url: 'https://a.example/cats', title: 'Cats' }, { url: 'https://b.example', snippet: 's' }])
      params.onCitations?.([{ url: 'https://a.example/cats', title: 'dup' }])
      params.onToolStatus?.({ tool: 'generate_image', status: 'running' })
      params.onImage?.({ b64: PNG_B64, mime: 'image/png', model: 'img-model', prompt: 'a cat', width: 8, height: 8 })
      const afterImage = [...useMessageGraphStore.getState().nodes.values()].find((n) => n.status === 'streaming')!
      live.push({ ...afterImage.message })
      params.onToolStatus?.({ tool: 'generate_image', status: 'done' })
      params.onChunk('Here is a cat [1].')
      params.onDone('Here is a cat [1].', { generationId: 'g', userMessageId: 'u1', assistantMessageId: 'a', finishReason: 'stop' })
    })

    const result = await executeStream({
      chatId: CHAT_ID, message: 'find cats', messageHistory: [], model: 'tool-model', maxTokens: 100,
      tools: { web_search: true, generate_image: true }, parentNodeId: 'u1', creds: CREDS,
    })

    expect(vi.mocked(api.sendMessage).mock.calls[0][0].tools).toEqual({ web_search: true, generate_image: true })
    expect(live[0].tools).toEqual([{ type: 'web_search', query: 'cats', status: 'running' }])
    // The image shows at once from memory, before its upload finished.
    const tempId = live[1].images![0].file_id
    expect(tempId).toMatch(/^local:/)
    expect(result.storedId).toBeTruthy()

    const stored = vi.mocked(api.storeMessage).mock.calls[0][0]
    expect(stored.file_ids).toEqual(['gen-file-1'])
    expect(JSON.parse(stored.encryptedContent)).toEqual({
      v: 1,
      text: 'Here is a cat [1].',
      images: [{ file_id: 'gen-file-1', prompt: 'a cat', model: 'img-model', mime: 'image/png', width: 8, height: 8, thumbnail_id: 'gen-thumb-1' }],
      citations: [{ url: 'https://a.example/cats', title: 'Cats' }, { url: 'https://b.example', snippet: 's' }],
      tools: [{ type: 'web_search', query: 'cats', status: 'done' }, { type: 'generate_image', status: 'done' }],
    })
    const upload = vi.mocked(uploadEncryptedFile).mock.calls[0][0]
    expect(upload).toMatchObject({ purpose: 'generated', metadata: { mime: 'image/png', kind: 'image', prompt: 'a cat', model: 'img-model' } })
    expect(new TextDecoder().decode(upload.bytes)).toBe('fake-png-bytes')
    expect(peekDecryptedFileUrl(tempId)).toBeUndefined()
    const node = useMessageGraphStore.getState().nodes.get(result.storedId!)
    expect(node?.message.images?.[0].file_id).toBe('gen-file-1')
  })

  it('stores an image-only reply (no text)', async () => {
    seed()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onImage?.({ b64: PNG_B64, mime: 'image/png', model: 'img', prompt: 'p' })
      params.onDone('', { generationId: 'g', userMessageId: 'u1', assistantMessageId: 'a', finishReason: 'stop' })
    })
    const result = await executeStream({ chatId: CHAT_ID, message: 'x', messageHistory: [], model: 'm', maxTokens: 10, parentNodeId: 'u1', creds: CREDS })
    expect(result.storedId).toBeTruthy()
    expect(JSON.parse(vi.mocked(api.storeMessage).mock.calls[0][0].encryptedContent).images).toHaveLength(1)
  })

  it('keeps the reply and warns when a generated image could not be saved', async () => {
    seed()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })
    vi.mocked(uploadEncryptedFile).mockRejectedValueOnce(new Error('quota'))
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onImage?.({ b64: PNG_B64, mime: 'image/png', model: 'img', prompt: 'p' })
      params.onChunk('text')
      params.onDone('text', { generationId: 'g', userMessageId: 'u1', assistantMessageId: 'a', finishReason: 'stop' })
    })
    const result = await executeStream({ chatId: CHAT_ID, message: 'x', messageHistory: [], model: 'm', maxTokens: 10, parentNodeId: 'u1', creds: CREDS })
    expect(result.warning).toMatch(/couldn’t be saved/)
    expect(vi.mocked(api.storeMessage).mock.calls[0][0].encryptedContent).toBe('text')
  })
})

describe('the web search VMs a reply used', () => {
  it('stores one record per VM inside the reply, and shows them on the streaming node', async () => {
    seed()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })
    const first = { endpoint_id: 'f3d28571-e2df-4862-b45a-d2112267c8c6', instance_id: '5813945712345678901', verified_at: '2026-12-19T12:00:00.000Z', document_sha256: 'a'.repeat(64), entry_index: 0, machine_type: 'c3-standard-4', image_sha256: 'b'.repeat(64), measurement_key_sha256: 'c'.repeat(64), mrtd: 'd'.repeat(96), rtmr0: 'e'.repeat(96), tcb: 'UpToDate', verifier: 'test' }
    const second = { ...first, instance_id: '5813945712345678902' }
    const live: Array<Partial<Message>> = []
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onSearchVm?.(first)
      params.onSearchVm?.(second)
      // A later search through the first VM replaces its record.
      params.onSearchVm?.({ ...first, verified_at: '2026-12-19T12:05:00.000Z' })
      live.push({ ...[...useMessageGraphStore.getState().nodes.values()].find((n) => n.status === 'streaming')!.message })
      params.onChunk('Answer.')
      params.onDone('Answer.', { generationId: 'g', userMessageId: 'u1', assistantMessageId: 'a', finishReason: 'stop' })
    })
    const result = await executeStream({ chatId: CHAT_ID, message: 'x', messageHistory: [], model: 'm', maxTokens: 10, tools: { web_search: true }, parentNodeId: 'u1', creds: CREDS })
    expect(live[0].search_vms?.map((record) => record.instance_id)).toEqual(['5813945712345678902', '5813945712345678901'])
    const stored = JSON.parse(vi.mocked(api.storeMessage).mock.calls[0][0].encryptedContent)
    expect(stored.search_vms).toEqual([second, { ...first, verified_at: '2026-12-19T12:05:00.000Z' }])
    expect(useMessageGraphStore.getState().nodes.get(result.storedId!)?.message.search_vms).toHaveLength(2)
  })
})

describe('reply text after tool rounds', () => {
  it('stores the server’s merged full_response (one leading think block)', async () => {
    seed()
    useMessageGraphStore.getState().setStreaming({ active: true, nodeIds: new Set(), abortController: new AbortController() })
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onChunk('<think>round one</think>')
      params.onToolStatus?.({ tool: 'web_search', query: 'q', status: 'running' })
      params.onToolStatus?.({ tool: 'web_search', query: 'q', status: 'error', error: 'Search is unavailable.', kind: 'upstream_error' })
      params.onChunk('<think>round two</think>Answer.')
      params.onDone('<think>round one\nround two</think>Answer.', { generationId: 'g', userMessageId: 'u1', assistantMessageId: 'a', finishReason: 'stop' })
    })
    await executeStream({ chatId: CHAT_ID, message: 'x', messageHistory: [], model: 'm', maxTokens: 10, parentNodeId: 'u1', creds: CREDS })
    const stored = JSON.parse(vi.mocked(api.storeMessage).mock.calls[0][0].encryptedContent)
    expect(stored.text).toBe('<think>round one\nround two</think>Answer.')
    expect(stored.tools).toEqual([{ type: 'web_search', query: 'q', status: 'error', error: 'Search is unavailable.' }])
  })
})

describe('tool toggles reach /send only for tool-capable models', () => {
  function setup(model: { id: string; supports_tools?: boolean; supported_features?: string[] }) {
    initMessageOperations({
      getCredentials: () => CREDS,
      getModel: () => model.id,
      getModelParams: () => ({}),
      getAdjustedParams: () => new Set(),
      getReasoningEnabled: () => false,
      getStripReasoningFromHistory: () => true,
      getAvailableModels: () => [model],
      getTools: () => ({ web_search: true, generate_image: false }),
      showAlert: vi.fn(),
      showConfirm: vi.fn(async () => true),
      showChoice: vi.fn(async () => null),
    })
    seed()
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onDone('ok', { generationId: 'g', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
    })
  }

  it('offers the toggled tools to a model that supports tools', async () => {
    setup({ id: 'tool-model', supported_features: ['tools'] })
    await composeSendMessage({ content: 'search please' })
    expect(vi.mocked(api.sendMessage).mock.calls[0][0].tools).toEqual({ web_search: true, generate_image: false })
  })

  it('sends no tools to a model the catalog says cannot call them', async () => {
    setup({ id: 'plain-model', supported_features: ['reasoning'] })
    await composeSendMessage({ content: 'search please' })
    expect(vi.mocked(api.sendMessage).mock.calls[0][0].tools).toBeUndefined()
  })
})
