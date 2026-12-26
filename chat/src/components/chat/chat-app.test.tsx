import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The whole chat UI against mocked API responses: the chat list with
 * decrypted titles, opening a chat, sending (user message stored encrypted
 * before /send, the streamed reply stored encrypted after), and the first
 * message of a new chat creating and titling it.
 */

const USER = {
  id: 'user-1',
  chutes_user_id: 'chutes-1',
  chutes_username: 'alice',
  chutes_connected: true,
  has_encryption_pin: true,
  is_active: true,
  // The backend offers web search here; a test below turns it off.
  web_search_enabled: true as boolean,
}

// This build "pins" a search VM measurement key (the bundle pins none yet): the session's flag decides.
vi.mock('@/lib/websearch/pin', () => ({ SEARCH_PINS: { measurementKeys: ['test-key'], endpointIds: ['00000000-0000-4000-8000-000000000001'], machineTypes: ['c3-standard-4'] }, searchPinned: () => true }))

vi.mock('@/components/encryption-provider', () => ({
  useEncryption: () => ({ user: USER, readyEpoch: 1, status: 'ready', signOut: vi.fn() }),
}))

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 100, size: 100, end: (index + 1) * 100, lane: 0 })),
    getTotalSize: () => count * 100,
    measureElement: () => undefined,
    scrollToIndex: () => undefined,
    resizeItem: () => undefined,
  }),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    getUserSettings: vi.fn(),
    getAvailableModels: vi.fn(),
    getModelUtilization: vi.fn(async () => ({})),
    getChats: vi.fn(),
    batchGetLastMessages: vi.fn(),
    getChutesBalance: vi.fn(),
    getChat: vi.fn(),
    getEncryptedMessages: vi.fn(),
    getMessageTreeMetadata: vi.fn(async () => ({ chat_id: '', active_message_id: null, total_messages: 0, messages: [] })),
    storeMessage: vi.fn(),
    sendMessage: vi.fn(),
    createChat: vi.fn(),
    updateChatTitle: vi.fn(async () => ({ id: 'x' })),
    clearModelCache: vi.fn(),
    getImageModels: vi.fn(async () => ({ models: [], defaults: { generate: null, edit: null } })),
    getMediaJob: vi.fn(),
  }
})

import * as api from '@/lib/api'
import { auth } from '@/lib/auth'
import { Aad, EncryptionService } from '@/lib/encryption'
import { DialogProvider } from '../dialogs'
import { ChatApp } from './chat-app'
import { usePreferencesStore } from '@/lib/stores/preferencesStore'
import { captureRequestedModel } from '@/lib/requested-model'
import { clearVideoJobs, keepVideoJob } from '@/lib/pending-video-jobs'

const PLAINTEXT: Record<string, string> = {
  'title-ct': 'Rust lifetimes',
  'u1-ct': 'How do lifetimes work?',
  'a1-ct': '<think>Explain simply.</think>They tie references to scopes.',
  'last-ct': 'They tie references to scopes.',
}

const MODELS = [
  { id: 'Qwen/Qwen3.6-27B-TEE', context_length: 131072, supports_reasoning: true, pricing: { prompt: 0.3, completion: 1.2 } },
  { id: 'zai-org/GLM-5.3', context_length: 200000, pricing: { prompt: 1.225, completion: 3.85 } },
]

function row(id: string, sender: 'user' | 'assistant', parent: string | null, second: number, model?: string): api.EncryptedMessageRow {
  return {
    id, sender, model, encrypted_content: `${id}-ct`, iv: 'iv', salt: '', enc_version: 3,
    timestamp: `2026-12-17T10:00:0${second}.000Z`, parent_message_id: parent,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  window.history.replaceState(null, '', '/')
  vi.spyOn(auth, 'getUser').mockReturnValue(USER)
  vi.spyOn(EncryptionService, 'decryptMessage').mockImplementation(async (payload) => PLAINTEXT[payload.encryptedContent] ?? `plain:${payload.encryptedContent}`)
  vi.spyOn(EncryptionService, 'encryptMessage').mockImplementation(async (content) => ({
    encryptedContent: `ct(${content})`, iv: 'iv', salt: '', enc_version: 3,
  }))
  vi.mocked(api.getUserSettings).mockResolvedValue({ favorite_models: [], chat_ui_settings: null })
  vi.mocked(api.getAvailableModels).mockResolvedValue(MODELS)
  vi.mocked(api.getChats).mockResolvedValue([
    { id: 'chat-1', title_encrypted: 'title-ct', title_iv: 'iv', title_enc_version: 3, last_activity: new Date().toISOString() },
  ])
  vi.mocked(api.batchGetLastMessages).mockResolvedValue({
    messages: { 'chat-1': { id: 'a1', sender: 'assistant', encrypted_content: 'last-ct', iv: 'iv', salt: '', enc_version: 3, timestamp: 't' } },
  })
  vi.mocked(api.getChutesBalance).mockResolvedValue({ connected: true, balance_usd: 12.4, top_up_url: 'https://chutes.ai/top-up' })
  vi.mocked(api.getChat).mockResolvedValue({
    id: 'chat-1', title_encrypted: 'title-ct', title_iv: 'iv', title_enc_version: 3,
    model_settings: { model: 'zai-org/GLM-5.3' }, active_message_id: 'a1',
  })
  vi.mocked(api.getEncryptedMessages).mockResolvedValue({
    messages: [row('u1', 'user', null, 0), row('a1', 'assistant', 'u1', 1, 'zai-org/GLM-5.3')],
    active_message_id: 'a1',
  })
  vi.mocked(api.storeMessage).mockImplementation(async (payload) => ({
    id: payload.client_id!, status: 'stored', has_siblings: false, is_fork: false,
  }))
  vi.mocked(api.sendMessage).mockImplementation(async (params) => {
    params.onStart?.({ generationId: 'g1', userMessageId: 'u', assistantMessageId: 'a' })
    params.onChunk('Borrow checking ')
    params.onChunk('keeps them valid.')
    params.onDone('Borrow checking keeps them valid.', { generationId: 'g1', userMessageId: 'u', assistantMessageId: 'a', finishReason: 'stop' })
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function renderApp() {
  return render(<DialogProvider><ChatApp /></DialogProvider>)
}

describe('the videos in the list of chats', () => {
  afterEach(() => clearVideoJobs())

  it('are looked up again after every check, for what another tab found out or a file that expired', async () => {
    const every = vi.spyOn(globalThis, 'setInterval')
    const job = { requestId: 'r1', jobId: 'j1', chatId: 'chat-1', parentId: 'u1', model: 'example/video-model', video: {}, startedAt: Date.now() }
    keepVideoJob(USER.id, job)
    vi.mocked(api.getMediaJob).mockResolvedValue({ id: 'j1', status: 'running', done: false, error: null, artifacts: [] } as unknown as api.MediaJob)
    renderApp()
    expect((await screen.findByTestId('chat-video')).textContent).toBe('Video to come')
    const minute = () => every.mock.calls.filter(([, ms]) => ms === 60_000).forEach(([run]) => (run as () => void)())
    // Another tab read that the job failed and forgot it: here there is nothing left to read.
    localStorage.clear()
    await act(async () => minute())
    expect(screen.queryByTestId('chat-video')).toBeNull()
    expect(api.getMediaJob).toHaveBeenCalledTimes(1)
    // Another tab keeps a finished one, until its file expires.
    const until = Date.now() + 3600_000
    keepVideoJob(USER.id, { ...job, expiresAt: new Date(until).toISOString() })
    await act(async () => minute())
    expect(screen.getByTestId('chat-video').textContent).toBe('Video ready')
    vi.spyOn(Date, 'now').mockReturnValue(until + 1)
    await act(async () => minute())
    expect(screen.queryByTestId('chat-video')).toBeNull()
  })
})

describe('ChatApp', () => {
  it('lists chats with titles and previews decrypted in the browser', async () => {
    renderApp()
    const sidebar = await screen.findByRole('complementary', { name: 'Chats' })
    expect(await within(sidebar).findByText('Rust lifetimes')).toBeTruthy()
    expect(within(sidebar).getByText('They tie references to scopes.')).toBeTruthy()
    expect(EncryptionService.decryptMessage).toHaveBeenCalledWith({ encryptedContent: 'title-ct', iv: 'iv', enc_version: 3 }, 'user-1', Aad.title('chat-1'))
  })

  it('opens a chat, applies its model, and shows the decrypted messages labelled by model', async () => {
    renderApp()
    fireEvent.click(await screen.findByText('Rust lifetimes', { selector: 'span' }))

    expect(await screen.findByText('How do lifetimes work?')).toBeTruthy()
    expect(screen.getByText('They tie references to scopes.', { selector: 'p' })).toBeTruthy()
    const reply = document.querySelector('[data-message-id="a1"]') as HTMLElement
    expect(within(reply).getByText('GLM-5.3')).toBeTruthy()
    expect(window.location.search).toBe('?c=chat-1')
    // The chat's model is selected in the picker.
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model(:|$)/ }).textContent).toContain('zai-org/GLM-5.3'))
  })

  it('stores the encrypted user message before /send, then streams and stores the reply', async () => {
    window.history.replaceState(null, '', '/?c=chat-1')
    renderApp()
    await screen.findByText('How do lifetimes work?')
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))

    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'And with structs?' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })

    expect(await within(screen.getByTestId('chat-message-list')).findByText('Borrow checking keeps them valid.')).toBeTruthy()
    const stores = vi.mocked(api.storeMessage).mock.calls.map((c) => c[0])
    expect(stores[0]).toMatchObject({
      chatId: 'chat-1', sender: 'user', parent_message_id: 'a1', encryptedContent: 'ct(And with structs?)', enc_version: 3,
    })
    expect(stores[1]).toMatchObject({
      sender: 'assistant', parent_message_id: stores[0].client_id, model: 'zai-org/GLM-5.3',
      encryptedContent: 'ct(Borrow checking keeps them valid.)', enc_version: 3, generation_id: 'g1',
    })
    const send = vi.mocked(api.sendMessage).mock.calls[0][0]
    expect(send.model).toBe('zai-org/GLM-5.3')
    expect(send.systemPrompt).toBeNull()
    // Reasoning is stripped from history by default.
    expect(send.messageHistory.map((m) => m.content)).toEqual([
      'How do lifetimes work?', 'They tie references to scopes.', 'And with structs?',
    ])
  })

  it('creates and titles a chat on the first message of a new chat', async () => {
    vi.mocked(api.createChat).mockResolvedValue({ id: 'chat-new', model_settings: { model: 'Qwen/Qwen3.6-27B-TEE' } })
    renderApp()
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))

    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'First question' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })

    expect(await within(screen.getByTestId('chat-message-list')).findByText('Borrow checking keeps them valid.')).toBeTruthy()
    expect(api.createChat).toHaveBeenCalledWith({ model_settings: expect.objectContaining({ model: 'Qwen/Qwen3.6-27B-TEE' }) })
    expect(vi.mocked(api.storeMessage).mock.calls[0][0]).toMatchObject({ chatId: 'chat-new', sender: 'user', parent_message_id: undefined })
    await waitFor(() => expect(api.updateChatTitle).toHaveBeenCalledWith('chat-new', {
      title_encrypted: 'ct(First question)', title_iv: 'iv', title_enc_version: 3,
    }))
    expect(window.location.search).toBe('?c=chat-new')
  })

  it('runs an incognito chat in memory: no chat, title, URL, list entry or stored message', async () => {
    vi.mocked(api.createChat).mockResolvedValue({ id: 'chat-new', model_settings: { model: 'Qwen/Qwen3.6-27B-TEE' } })
    renderApp()
    const sidebar = await screen.findByRole('complementary', { name: 'Chats' })
    await within(sidebar).findByText('Rust lifetimes')
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))

    const toggle = screen.getByTestId('incognito-toggle')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByTestId('incognito-indicator')).toBeNull()
    // The model picked on the new-chat screen stays when incognito is turned on.
    act(() => usePreferencesStore.getState().set({ selectedModel: 'zai-org/GLM-5.3' }))
    fireEvent.click(toggle)
    expect(screen.getByTestId('incognito-toggle')).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('incognito-indicator')).toHaveTextContent('Incognito')
    expect(screen.getByTestId('incognito-empty-state')).toHaveTextContent(/isn.t saved/)
    expect(screen.getByTestId('incognito-note')).toBeTruthy()

    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'A private question' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    const list = screen.getByTestId('chat-message-list')
    expect(await within(list).findByText('Borrow checking keeps them valid.')).toBeTruthy()
    expect(within(list).getByText('A private question')).toBeTruthy()

    expect(api.createChat).not.toHaveBeenCalled()
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(api.updateChatTitle).not.toHaveBeenCalled()
    expect(EncryptionService.encryptMessage).not.toHaveBeenCalled()
    expect(window.location.search).toBe('')
    expect(within(sidebar).queryByText(/private question/)).toBeNull()
    const send = vi.mocked(api.sendMessage).mock.calls[0][0]
    expect(send.chatId.startsWith('incognito-')).toBe(true)
    expect(send.model).toBe('zai-org/GLM-5.3')
    expect(screen.getByTestId('incognito-indicator')).toBeTruthy()
    expect(Object.keys(localStorage).filter((key) => key.includes('composer:'))).toEqual([])
    // An incognito chat can't be shared, forked, duplicated or deleted as a stored chat.
    fireEvent.click(screen.getByRole('button', { name: 'Chat actions' }))
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual(['Context and summary', 'Select messages'])
    fireEvent.click(screen.getByRole('button', { name: 'Chat actions' }))

    // Turning incognito off asks, then ends it: its messages are gone.
    fireEvent.click(screen.getByTestId('incognito-toggle'))
    fireEvent.click(await screen.findByRole('button', { name: 'End chat' }))
    await waitFor(() => expect(within(screen.getByTestId('chat-main')).queryByText('A private question')).toBeNull())
    expect(screen.queryByTestId('incognito-indicator')).toBeNull()
    expect(screen.getByTestId('incognito-toggle')).toHaveAttribute('aria-pressed', 'false')
  })

  it('a stored chat that opens while the switch is pressed is never shown as incognito', async () => {
    let created!: (chat: api.ChatDetail) => void
    vi.mocked(api.createChat).mockImplementation(() => new Promise((resolve) => { created = resolve }))
    renderApp()
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'A normal question' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    // The stored chat is still being created: the switch waits.
    expect(screen.getByTestId('incognito-toggle')).toBeDisabled()
    fireEvent.click(screen.getByTestId('incognito-toggle'))
    await act(async () => created({ id: 'chat-new', model_settings: { model: 'Qwen/Qwen3.6-27B-TEE' } }))
    expect(await within(screen.getByTestId('chat-message-list')).findByText('Borrow checking keeps them valid.')).toBeTruthy()
    expect(screen.queryByTestId('incognito-indicator')).toBeNull()
    expect(screen.queryByTestId('incognito-note')).toBeNull()
    expect(screen.queryByTestId('incognito-toggle')).toBeNull()
    expect(vi.mocked(api.storeMessage).mock.calls[0][0]).toMatchObject({ chatId: 'chat-new', sender: 'user' })
  })

  it('starting a new chat or opening another one ends an incognito chat', async () => {
    renderApp()
    const sidebar = await screen.findByRole('complementary', { name: 'Chats' })
    await within(sidebar).findByText('Rust lifetimes')
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId('incognito-toggle'))
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Gone soon' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    expect(await within(screen.getByTestId('chat-message-list')).findByText('Gone soon')).toBeTruthy()

    fireEvent.click(within(sidebar).getByText('Rust lifetimes', { selector: 'span' }))
    expect(await screen.findByText('How do lifetimes work?')).toBeTruthy()
    expect(screen.queryByText('Gone soon')).toBeNull()
    expect(screen.queryByTestId('incognito-indicator')).toBeNull()
    // A stored chat has no incognito switch; a new chat starts without incognito.
    expect(screen.queryByTestId('incognito-toggle')).toBeNull()
    expect(api.storeMessage).not.toHaveBeenCalled()
  })

  it('shows the billing banner, and only it, when Chutes refuses the send', async () => {
    window.history.replaceState(null, '', '/?c=chat-1')
    vi.mocked(api.sendMessage).mockImplementation(async (params) => {
      params.onError('Your Chutes balance is too low.', 'chutes_balance')
    })
    renderApp()
    await screen.findByText('How do lifetimes work?')
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))

    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Hello?' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })

    const banner = await screen.findByTestId('billing-error-banner')
    expect(banner).toHaveTextContent(/Chutes declined the request: your balance.* is too low/)
    expect(screen.getAllByRole('link', { name: /Add funds/ }).length).toBeGreaterThan(0)
    // One message: no toast with the provider's text, and the balance notice gives way to the banner.
    expect(screen.queryByText('Your Chutes balance is too low.')).toBeNull()
    expect(screen.queryByTestId('chutes-billed-notice')).toBeNull()
    // The message itself was stored: the composer doesn't get it back (a
    // resend would duplicate it; "Generate response" retries the reply).
    expect(vi.mocked(api.storeMessage).mock.calls[0][0]).toMatchObject({ sender: 'user' })
    expect((box as HTMLTextAreaElement).value).toBe('')
  })

  it('offers no web search, and sends no search flag, when the backend doesn’t offer it', async () => {
    USER.web_search_enabled = false
    try {
      const toolModels = MODELS.map((m) => ({ ...m, supported_features: ['tools'] }))
      vi.mocked(api.getAvailableModels).mockResolvedValue(toolModels)
      window.history.replaceState(null, '', '/?c=chat-1')
      renderApp()
      await screen.findByText('How do lifetimes work?')
      const imageTool = await screen.findByRole('button', { name: 'Image tool' })
      await waitFor(() => expect(imageTool).toBeEnabled())
      expect(screen.queryByRole('button', { name: 'Search' })).toBeNull()
      expect(within(screen.getByRole('group', { name: 'Tools' })).getAllByRole('button')).toHaveLength(1)
      // A search toggle left on from before (this chat's stored tools) is not sent either.
      act(() => usePreferencesStore.getState().setChatTools({ webSearchEnabled: true }))

      fireEvent.click(imageTool)
      const box = screen.getByRole('textbox', { name: 'Message' })
      fireEvent.change(box, { target: { value: 'Draw a crab' } })
      await act(async () => {
        fireEvent.keyDown(box, { key: 'Enter' })
      })
      await waitFor(() => expect(api.sendMessage).toHaveBeenCalled())
      expect(vi.mocked(api.sendMessage).mock.calls[0][0].tools).toMatchObject({ web_search: false, generate_image: true })
    } finally {
      USER.web_search_enabled = true
    }
  })

  it('keeps the tool toggles per chat: a new chat starts with them off', async () => {
    const toolModels = MODELS.map((m) => ({ ...m, supported_features: ['tools'] }))
    vi.mocked(api.getAvailableModels).mockResolvedValue(toolModels)
    // Web search runs only with a model that runs end-to-end encrypted: chat-1 uses one here.
    vi.mocked(api.getChat).mockResolvedValue({
      id: 'chat-1', title_encrypted: 'title-ct', title_iv: 'iv', title_enc_version: 3,
      model_settings: { model: 'Qwen/Qwen3.6-27B-TEE' }, active_message_id: 'a1',
    })
    vi.mocked(api.createChat).mockResolvedValue({ id: 'chat-new', model_settings: { model: 'Qwen/Qwen3.6-27B-TEE' } })
    window.history.replaceState(null, '', '/?c=chat-1')
    renderApp()
    await screen.findByText('How do lifetimes work?')
    const search = () => screen.getByRole('button', { name: 'Search' })
    const imageTool = () => screen.getByRole('button', { name: 'Image tool' })
    await waitFor(() => expect(search()).toBeEnabled())

    // On in chat-1.
    fireEvent.click(search())
    expect(search()).toHaveAttribute('aria-pressed', 'true')

    // A new chat starts with both off.
    fireEvent.click(screen.getByRole('button', { name: /New chat/ }))
    await waitFor(() => expect(search()).toHaveAttribute('aria-pressed', 'false'))
    expect(imageTool()).toHaveAttribute('aria-pressed', 'false')

    // Back in chat-1: its toggles come back.
    fireEvent.click(screen.getByText('Rust lifetimes', { selector: 'span' }))
    await screen.findByText('How do lifetimes work?')
    await waitFor(() => expect(search()).toHaveAttribute('aria-pressed', 'true'))
    expect(imageTool()).toHaveAttribute('aria-pressed', 'false')

    // The new-chat screen's toggles go with its first message into the chat it creates.
    fireEvent.click(screen.getByRole('button', { name: /New chat/ }))
    await waitFor(() => expect(search()).toHaveAttribute('aria-pressed', 'false'))
    fireEvent.click(imageTool())
    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Draw a crab' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled())
    expect(vi.mocked(api.sendMessage).mock.calls[0][0].tools).toMatchObject({ web_search: false, generate_image: true })
    expect(window.location.search).toBe('?c=chat-new')
    expect(imageTool()).toHaveAttribute('aria-pressed', 'true')
    expect(search()).toHaveAttribute('aria-pressed', 'false')

    // Still remembered after visiting another chat.
    fireEvent.click(screen.getByText('Rust lifetimes', { selector: 'span' }))
    await waitFor(() => expect(search()).toHaveAttribute('aria-pressed', 'true'))
    expect(imageTool()).toHaveAttribute('aria-pressed', 'false')
    // Nothing about the toggles is written to storage.
    expect(localStorage.getItem('chutes_chat_ui_memory') ?? '').not.toMatch(/webSearch|imageTool/)
  })

  it('starts a new chat with the model a "Chat with this model" link named', async () => {
    window.history.replaceState(null, '', '/?model=zai-org%2FGLM-5.3&utm_source=chutes.ai')
    captureRequestedModel()
    expect(window.location.search).toBe('?utm_source=chutes.ai')
    vi.mocked(api.createChat).mockResolvedValue({ id: 'chat-new', model_settings: { model: 'zai-org/GLM-5.3' } })
    renderApp()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model(:|$)/ }).textContent).toContain('zai-org/GLM-5.3'))
    expect(screen.getByRole('group', { name: 'Composer mode' }).querySelector('[aria-pressed="true"]')?.textContent).toBe('Chat')
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))

    const box = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(box, { target: { value: 'Hello' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled())
    expect(api.createChat).toHaveBeenCalledWith({ model_settings: expect.objectContaining({ model: 'zai-org/GLM-5.3' }) })
    expect(vi.mocked(api.sendMessage).mock.calls[0][0].model).toBe('zai-org/GLM-5.3')
    // Used once: the request is gone.
    expect(sessionStorage.length).toBe(0)
  })

  it('opens image mode with the image model a link named', async () => {
    vi.mocked(api.getImageModels).mockResolvedValue({
      models: [
        { id: 'z-image-turbo', name: 'Z-Image Turbo', slug: 'vonkaiser-z-image-turbo', kind: 'generate' },
        { id: 'Qwen-Image-TEE', name: 'Qwen Image', slug: 'vonkaiser-qwen-image-tee', kind: 'generate' },
      ],
      defaults: { generate: 'z-image-turbo', edit: null },
    })
    window.history.replaceState(null, '', '/?model=Qwen-Image-TEE')
    captureRequestedModel()
    renderApp()
    await waitFor(() => expect(usePreferencesStore.getState().composerMode).toBe('image'))
    expect(usePreferencesStore.getState().selectedImageModel).toBe('generate:Qwen-Image-TEE')
    expect(screen.getByRole('group', { name: 'Composer mode' }).querySelector('[aria-pressed="true"]')?.textContent).toBe('Image')
    // The chat model stays the default.
    expect(usePreferencesStore.getState().selectedModel).toBe('Qwen/Qwen3.6-27B-TEE')
  })

  it('leaves a chat the user opened while the model list loaded alone', async () => {
    let listModels!: (models: typeof MODELS) => void
    vi.mocked(api.getAvailableModels).mockReturnValue(new Promise((resolve) => { listModels = resolve }))
    window.history.replaceState(null, '', '/?model=Qwen%2FQwen3.6-27B-TEE')
    captureRequestedModel()
    renderApp()
    fireEvent.click(await screen.findByText('Rust lifetimes', { selector: 'span' }))
    expect(await screen.findByText('How do lifetimes work?')).toBeTruthy()
    await act(async () => listModels(MODELS))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model(:|$)/ }).textContent).toContain('zai-org/GLM-5.3'))
    expect(usePreferencesStore.getState().selectedModel).toBe('zai-org/GLM-5.3')
    expect(window.location.search).toBe('?c=chat-1')
  })

  it('keeps the default model, quietly, for a model it does not list', async () => {
    vi.mocked(api.getImageModels).mockResolvedValue({ models: [], defaults: { generate: null, edit: null } })
    window.history.replaceState(null, '', '/?model=retired%2FModel')
    captureRequestedModel()
    renderApp()
    await waitFor(() => expect(api.getImageModels).toHaveBeenCalled())
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))
    expect(screen.getByRole('button', { name: /^Model(:|$)/ }).textContent).toContain('Qwen/Qwen3.6-27B-TEE')
    expect(usePreferencesStore.getState().composerMode).toBe('chat')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.body.textContent).not.toContain('retired/Model')
  })

  it('holds a send while a message edit is open', async () => {
    window.history.replaceState(null, '', '/?c=chat-1')
    renderApp()
    await screen.findByText('How do lifetimes work?')
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).disabled).toBe(false))

    const userRow = document.querySelector('[data-message-id="u1"]') as HTMLElement
    fireEvent.click(within(userRow).getByRole('button', { name: 'Edit message' }))
    expect(within(userRow).getByRole('textbox', { name: 'Edit message' })).toBeTruthy()

    const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: 'Not yet' } })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    expect(await screen.findByText('Finish or cancel the current edit before sending a new message.')).toBeTruthy()
    expect(api.storeMessage).not.toHaveBeenCalled()
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(box.value).toBe('Not yet')
  })
})
